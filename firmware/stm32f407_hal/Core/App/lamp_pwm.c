#include "lamp_pwm.h"
#include <math.h>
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
    float alpha=((float)cct-2700.f)/3800.f;
    if(alpha<0.f)alpha=0.f; else if(alpha>1.f)alpha=1.f;
    float b=power?(float)bright/100.f:0.f;
    if(b<0.f)b=0.f; else if(b>1.f)b=1.f;
    float dest[]={powf(b*(1.f-alpha),2.2f),powf(b*alpha,2.2f)};
    if (p->target[0]==dest[0] && p->target[1]==dest[1]) return;
    lamp_pwm_tick(p);
    for (unsigned i=0;i<2;++i) {p->start[i]=p->current[i];p->target[i]=dest[i];}
    p->tick=HAL_GetTick();
}
void lamp_pwm_tick(LampPwm *p) {
    float t=(HAL_GetTick()-p->tick)/300.f;
    if(t>1.f)t=1.f;
    for(unsigned i=0;i<2;++i) {
        p->current[i]=p->start[i]+(p->target[i]-p->start[i])*t;
        __HAL_TIM_SET_COMPARE(p->timer,i?TIM_CHANNEL_2:TIM_CHANNEL_1,
            (uint32_t)(p->current[i]*(__HAL_TIM_GET_AUTORELOAD(p->timer)+1u)));
    }
}
