#include "lamp_pwm.h"
#include <math.h>
void lamp_pwm_compute_duties(bool power,uint16_t bright,uint16_t cct,float *warm,float *cool) {
    float alpha=fmaxf(0.f,fminf(1.f,((float)cct-2700.f)/3800.f));
    float b=power?fminf(1.f,bright/100.f):0.f;
    float total=powf(b,2.2f);
    *warm=total*(1.f-alpha);
    *cool=total*alpha;
}
#ifndef LAMP_PWM_HOST_TEST
#include <string.h>
HAL_StatusTypeDef lamp_pwm_init(LampPwm *p,TIM_HandleTypeDef *t) {
    memset(p,0,sizeof *p);p->timer=t;
    __HAL_TIM_SET_COMPARE(t,TIM_CHANNEL_1,0);
    __HAL_TIM_SET_COMPARE(t,TIM_CHANNEL_2,0);
    if (HAL_TIM_PWM_Start(t,TIM_CHANNEL_1)!=HAL_OK) return HAL_ERROR;
    if (HAL_TIM_PWM_Start(t,TIM_CHANNEL_2)!=HAL_OK) {HAL_TIM_PWM_Stop(t,TIM_CHANNEL_1);return HAL_ERROR;}
    return HAL_OK;
}
void lamp_pwm_set(LampPwm *p,bool power,uint16_t bright,uint16_t cct) {
    lamp_pwm_set_ramp(p,power,bright,cct,300u);
}
void lamp_pwm_set_ramp(LampPwm *p,bool power,uint16_t bright,uint16_t cct,uint32_t ramp_ms) {
    float dest[2];
    lamp_pwm_compute_duties(power,bright,cct,&dest[0],&dest[1]);
    if (p->target[0]==dest[0] && p->target[1]==dest[1]) return;
    lamp_pwm_tick(p);
    for (unsigned i=0;i<2;++i) {p->start[i]=p->current[i];p->target[i]=dest[i];}
    p->tick=HAL_GetTick();
    p->ramp_ms=ramp_ms;
}
void lamp_pwm_tick(LampPwm *p) {
    float t=p->ramp_ms?(HAL_GetTick()-p->tick)/(float)p->ramp_ms:1.f;
    if(t>1.f)t=1.f;
    for(unsigned i=0;i<2;++i) {
        p->current[i]=p->start[i]+(p->target[i]-p->start[i])*t;
        __HAL_TIM_SET_COMPARE(p->timer,i?TIM_CHANNEL_2:TIM_CHANNEL_1,
            (uint32_t)(p->current[i]*(__HAL_TIM_GET_AUTORELOAD(p->timer)+1u)));
    }
}
#endif
