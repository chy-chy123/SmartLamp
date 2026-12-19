#include "app_main.h"
#include <stdio.h>
#include <string.h>
#include <assert.h>
TIM_HandleTypeDef htim4,htim3;
UART_HandleTypeDef huart1,huart2;
I2C_HandleTypeDef hi2c1;
static uint32_t now;
static int sensor_fault;
static char tel[160];
static unsigned acks[2], seq[2][64];
static int busy[2];
uint32_t HAL_GetTick(void){return now;}
HAL_StatusTypeDef HAL_TIM_Encoder_Start(TIM_HandleTypeDef*t,int c){assert(t && c==TIM_CHANNEL_ALL);return HAL_OK;}
HAL_StatusTypeDef HAL_TIM_PWM_Start(TIM_HandleTypeDef*t,int c){assert(t && c<=1);return HAL_OK;}
HAL_StatusTypeDef HAL_TIM_PWM_Stop(TIM_HandleTypeDef*t,int c){assert(t && c<=1);return HAL_OK;}
HAL_StatusTypeDef HAL_UARTEx_ReceiveToIdle_DMA(UART_HandleTypeDef*u,uint8_t*p,uint16_t n){assert(n==128);u->dma=p;return HAL_OK;}
HAL_StatusTypeDef HAL_UART_DMAStop(UART_HandleTypeDef*u){u->dma=NULL;return HAL_OK;}
HAL_StatusTypeDef HAL_UART_Transmit_IT(UART_HandleTypeDef*u,uint8_t*p,uint16_t n){
    unsigned port=u==&huart1?0u:1u;
    if(busy[port])return HAL_ERROR;
    printf("t=%u UART%u %.*s",now,port+1,(int)n,(char*)p);
    if(!memcmp(p,"ACK:",4)){
        unsigned id;char status[8];
        assert(sscanf((char*)p,"ACK:%u:%7s",&id,status)==2);
        assert(!strcmp(status,id==8?"OK":"PONG"));assert(acks[port]<64);
        seq[port][acks[port]++]=id;
    }else if(!port){assert(n<sizeof tel);memcpy(tel,p,n);tel[n]=0;}
    u->gState=1;return HAL_OK;
}
HAL_StatusTypeDef HAL_I2C_Master_Transmit(I2C_HandleTypeDef*b,int addr,uint8_t*p,uint16_t n,uint32_t ms){assert(b && p && n && ms);return addr==0x46 && sensor_fault ? HAL_ERROR : HAL_OK;}
HAL_StatusTypeDef HAL_I2C_Master_Receive(I2C_HandleTypeDef*b,int addr,uint8_t*p,uint16_t n,uint32_t ms){assert(b && addr==0x46 && n==2 && ms);p[0]=2;p[1]=88;return sensor_fault?HAL_ERROR:HAL_OK;}
int HAL_GPIO_ReadPin(int port,int pin){assert(port==GPIOB && (pin==GPIO_PIN_0 || pin==GPIO_PIN_12));return GPIO_PIN_SET;}
void HAL_GPIO_WritePin(int port,int pin,int value){assert(port==GPIOC && (pin==GPIO_PIN_4 || pin==GPIO_PIN_5) && (value==0 || value==1));}
static void tick(uint32_t t){now=t;huart1.gState=huart2.gState=HAL_UART_STATE_READY;app_main_tick();}
#define CHECK(x) do {if(!(x)){fprintf(stderr,"FAIL line %d: %s\n",__LINE__,#x);return 1;}}while(0)
static int sensor_test(void){
    tick(0);tick(200);tick(1000);
    CHECK(strstr(tel,",lux=500,")!=NULL);
    sensor_fault=1;tick(1200);tick(1400);tick(2000);tick(3000);
    CHECK(strstr(tel,"TEL2:power=1,bright=75,") && strstr(tel,",lux=0,") && strstr(tel,",lux_valid=0\n"));
    sensor_fault=0;tick(3200);
    CHECK(strstr(tel,",lux_valid=0\n"));
    tick(3400);CHECK(strstr(tel,"TEL:") && strstr(tel,",lux=500,"));
    sensor_fault=1;tick(3600);CHECK(strstr(tel,",lux_valid=0\n"));
    puts("PASS F1: valid -> read/init failures -> init only -> new sample -> second failure");return 0;
}
static void inject(UART_HandleTypeDef *u, unsigned first, unsigned last, unsigned port){
    static size_t offset[2];
    for(unsigned i=first;i<=last;i++){
        char command[40];
        int n=snprintf(command,sizeof command,"CMD:%u:%s\n",i,i==8?"POWER:0":"PING");
        for(int j=0;j<n;j++){
            u->dma[offset[port]++]=(uint8_t)command[j];
            if(offset[port]==128){app_uart_rx_event(u,128);offset[port]=0;}
        }
    }
    if(offset[port])app_uart_rx_event(u,(uint16_t)offset[port]);
}
static int burst_test(void){
    tick(0);tick(200);
    inject(&huart1,1,8,0);inject(&huart2,101,108,1);
    busy[1]=1;
    for(unsigned i=0;i<20;i++)tick(210+i);
    printf("UART1 ack_count=%u/8; busy UART2=%u\n",acks[0],acks[1]);
    CHECK(acks[0]==8 && !acks[1]);CHECK(strstr(tel,"power=0,"));
    inject(&huart2,109,124,1);inject(&huart1,9,24,0);
    busy[1]=0;
    for(unsigned i=0;i<40;i++)tick(240+i);
    for(unsigned port=0;port<2;port++){
        CHECK(acks[port]==24);
        for(unsigned j=0;j<24;j++)CHECK(seq[port][j]==port*100+j+1);
    }
    puts("PASS F2: two UARTs, 24+24 ordered replies, TX busy and DMA wrap");return 0;
}
int main(int argc,char **argv){
    CHECK(app_main_init()==HAL_OK);
    if(argc==2 && !strcmp(argv[1],"burst"))return burst_test();
    return sensor_test();
}
