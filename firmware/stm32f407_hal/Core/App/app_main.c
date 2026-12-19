#include "app_main.h"
#include "protocol.h"
#include "pid_lux.h"
#include "lamp_pwm.h"
#include "bh1750.h"
#include "alarm_mgr.h"
#include "oled_ui.h"
#include <string.h>
extern TIM_HandleTypeDef htim4,htim3;
extern UART_HandleTypeDef huart1,huart2;
extern I2C_HandleTypeDef hi2c1;

#define DMA_SIZE 128u
#define RING_SIZE 512u
#define ACK_SLOTS 8u
typedef struct {
    UART_HandleTypeDef *uart;
    uint8_t dma[DMA_SIZE],ring[RING_SIZE];
    volatile uint16_t head,tail;
    uint16_t last;
    volatile bool overflow,restart;
    ProtocolRx parser;
    char outgoing[160];
    char ack_queue[ACK_SLOTS][48];
    unsigned ack_head,ack_tail;
    bool tel_dirty;
    uint32_t tel_at;
} Link;
static Link links[2];
static LampState state={.power=true,.bright=75,.cct=4200,.target_lux=500,.mode=AUTO};
static LampPwm pwm;
static PresenceCtrl presence_ctrl;
static OledUi oled;
static PidLux pid;
static uint32_t lux_at,oled_at,button_at;
static uint16_t encoder;
static bool button_down,button_long;
static volatile uint32_t io_errors; /* Inspect with debugger; no fake sensor values. */
static bool sensor_ready,oled_ready;

static void mark_dirty(void) {
    links[0].tel_dirty=true;
    links[1].tel_dirty=true;
}

static Link *get_link(UART_HandleTypeDef *u) {
    for(unsigned i=0;i<2;++i) if(links[i].uart==u)return &links[i];
    return NULL;
}
static HAL_StatusTypeDef start_rx(Link *l) {
    l->last=0;
    return HAL_UARTEx_ReceiveToIdle_DMA(l->uart,l->dma,DMA_SIZE);
}
void app_uart_rx_event(UART_HandleTypeDef *u,uint16_t size) {
    Link *l=get_link(u);
    if(!l || size==0u || size>DMA_SIZE)return;
    /* Circular DMA: Size is 1..DMA_SIZE (TC reports DMA_SIZE); handle full wrap without dropping bytes. */
    uint16_t count;
    if(size>l->last) {
        count=(uint16_t)(size-l->last);
    } else if(size<l->last) {
        count=(uint16_t)(DMA_SIZE-l->last+size);
    } else {
        return;
    }
    while(count--) {
        uint16_t next=(uint16_t)((l->head+1u)%RING_SIZE);
        if(next==l->tail) l->overflow=true;
        else {l->ring[l->head]=l->dma[l->last];l->head=next;}
        l->last=(uint16_t)((l->last+1u)%DMA_SIZE);
    }
}
void app_uart_error(UART_HandleTypeDef *u) {
    Link *l=get_link(u);
    if(l)l->restart=true;
}
static void tx(const char *line,void *ctx) {
    Link *l=ctx;
    unsigned next=(l->ack_head+1u)%ACK_SLOTS;
    if(next==l->ack_tail) {++io_errors;return;}
    size_t n=strlen(line);
    if(n>=sizeof l->ack_queue[0]) {++io_errors;return;}
    memcpy(l->ack_queue[l->ack_head],line,n+1);
    l->ack_head=next;
    if(!strstr(line, ":PONG\n")) mark_dirty();
}
static bool send_async(Link *l,const char *line) {
    if(l->uart->gState!=HAL_UART_STATE_READY)return false;
    size_t n=strlen(line);
    if(n>=sizeof l->outgoing){++io_errors;return false;}
    memcpy(l->outgoing,line,n+1);
    if(HAL_UART_Transmit_IT(l->uart,(uint8_t*)l->outgoing,(uint16_t)n)!=HAL_OK){++io_errors;return false;}
    return true;
}
static void flush_ack(Link *l) {
    if(l->ack_tail!=l->ack_head && send_async(l,l->ack_queue[l->ack_tail]))
        l->ack_tail=(l->ack_tail+1u)%ACK_SLOTS;
}
static void drain(Link *l) {
    if(l->restart) {
        HAL_UART_DMAStop(l->uart);
        l->tail=l->head;l->parser=(ProtocolRx){0};
        l->restart=false;
        if(start_rx(l)!=HAL_OK){l->restart=true;++io_errors;}
    }
    if(l->overflow) {
        l->overflow=false;l->tail=l->head;l->parser.overflow=true;++io_errors;
    }
    while(l->tail!=l->head) {
        /* RX ISR only appends bytes. Only this task produces replies, so a
           free slot here guarantees protocol_feed can commit one command.
           Leave unconsumed bytes in the RX ring while TX is backpressured. */
        if((l->ack_head+1u)%ACK_SLOTS==l->ack_tail)break;
        uint8_t ch=l->ring[l->tail];l->tail=(l->tail+1)%RING_SIZE;
        uint16_t old=state.bright;LampMode mode=state.mode;
        protocol_feed(&l->parser,&state,&ch,1,tx,l);
        if(state.bright!=old || state.mode!=mode)pid_lux_reset(&pid,state.bright);
    }
}
HAL_StatusTypeDef app_main_init(void) {
    if(lamp_pwm_init(&pwm,&htim4)!=HAL_OK)return HAL_ERROR;
    if(HAL_TIM_Encoder_Start(&htim3,TIM_CHANNEL_ALL)!=HAL_OK)return HAL_ERROR;
    encoder=(uint16_t)__HAL_TIM_GET_COUNTER(&htim3);
    links[0].uart=&huart1;links[1].uart=&huart2;
    for(unsigned i=0;i<2;++i)if(start_rx(&links[i])!=HAL_OK)return HAL_ERROR;
    state.lux_invalid=true;
    sensor_ready=bh1750_init(&hi2c1)==HAL_OK;
    oled_ready=oled_ui_init(&oled,&hi2c1)==HAL_OK;
    if(!sensor_ready || !oled_ready)++io_errors;
    pid_lux_reset(&pid,state.bright);
    lux_at=oled_at=HAL_GetTick();
    for(unsigned i=0;i<2;++i){links[i].tel_at=lux_at;links[i].tel_dirty=true;}
    return HAL_OK;
}
static void local_controls(uint32_t now) {
    uint16_t count=(uint16_t)__HAL_TIM_GET_COUNTER(&htim3);
    int16_t delta=(int16_t)(count-encoder);
    if(delta>=4 || delta<=-4) {
        int steps=delta/4;encoder=(uint16_t)(encoder+steps*4);
        int bright=(int)state.bright+steps;
        state.bright=(uint16_t)(bright<0?0:bright>100?100:bright);
        state.mode=MANUAL;pid_lux_reset(&pid,state.bright);mark_dirty();
    }
    bool down=HAL_GPIO_ReadPin(GPIOB,GPIO_PIN_0)==GPIO_PIN_RESET;
    if(down && !button_down){button_at=now;button_long=false;}
    if(down && !button_long && now-button_at>=800) {
        state.mode=state.mode==AUTO?MANUAL:AUTO;
        pid_lux_reset(&pid,state.bright);button_long=true;mark_dirty();
    }
    if(!down && button_down && !button_long && now-button_at>=30) {state.power=!state.power;presence_on_manual_power(&presence_ctrl);mark_dirty();}
    button_down=down;
    bool present=HAL_GPIO_ReadPin(GPIOB,GPIO_PIN_12)==GPIO_PIN_SET;
    if(presence_step(&state,&presence_ctrl,present,now))mark_dirty();
}
void app_main_tick(void) {
    uint32_t now=HAL_GetTick();
    LampState before=state;
    for(unsigned i=0;i<2;++i){drain(&links[i]);flush_ack(&links[i]);}
    local_controls(now);
    bool control_changed=before.power!=state.power || before.bright!=state.bright
                      || before.cct!=state.cct || before.mode!=state.mode;
    if(before.power!=state.power)pid_lux_reset(&pid,state.bright);
    uint32_t ramp=300u;
    if(now-lux_at>=200) {
        lux_at=now;
        if(!sensor_ready) {
            /* Initialization is not a measurement. Wait a full sample period. */
            sensor_ready=bh1750_init(&hi2c1)==HAL_OK;
            if(!sensor_ready)++io_errors;
        } else if(bh1750_read(&hi2c1,&state.lux)!=HAL_OK) {
            sensor_ready=false;
            state.lux_invalid=true;
            ++io_errors;
            mark_dirty();
        } else if(state.lux_invalid) {
            state.lux_invalid=false;
            pid_lux_reset(&pid,state.bright);
            mark_dirty();
        } else if(!control_changed && state.power && (state.mode==AUTO || state.mode==FOCUS)) {
            uint16_t previous=state.bright;
            state.bright=(uint16_t)(pid_lux_step(&pid,state.target_lux,state.lux)+0.5f);
            if(state.bright!=previous)ramp=120u;
        }
    }
    lamp_pwm_set_ramp(&pwm,state.power,state.bright,state.cct,ramp);
    lamp_pwm_tick(&pwm);
    alarm_mgr_tick(state.alarm,state.armed);
    if(links[0].tel_dirty || links[1].tel_dirty || now-links[0].tel_at>=1000u || now-links[1].tel_at>=1000u) {
        char line[160];int n=protocol_telemetry(&state,line,sizeof line);
        if(n>0 && n<(int)sizeof line) {
            for(unsigned i=0;i<2;++i) {
                if((links[i].tel_dirty || now-links[i].tel_at>=1000u)
                        && links[i].ack_tail==links[i].ack_head
                        && links[i].uart->gState==HAL_UART_STATE_READY) {
                    if(send_async(&links[i],line)){links[i].tel_dirty=false;links[i].tel_at=now;}
                }
            }
        }
    }
    /* One OLED page per visit, not a full-screen blocking transfer. */
    if(now-oled_at>=50) {
        oled_at=now;
        if(!oled_ready)oled_ready=oled_ui_init(&oled,&hi2c1)==HAL_OK;
        else if(oled_ui_tick(&oled,&state)!=HAL_OK){oled_ready=false;++io_errors;}
    }
}
