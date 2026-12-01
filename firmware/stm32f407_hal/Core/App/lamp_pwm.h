#ifndef LAMP_PWM_H
#define LAMP_PWM_H
#include <stdbool.h>
#include <stdint.h>
void lamp_pwm_compute_duties(bool, uint16_t, uint16_t, float *, float *);
#ifndef LAMP_PWM_HOST_TEST
#include "stm32f4xx_hal.h"
typedef struct {TIM_HandleTypeDef *timer; float start[2], current[2], target[2]; uint32_t tick, ramp_ms;} LampPwm;
HAL_StatusTypeDef lamp_pwm_init(LampPwm *,TIM_HandleTypeDef *);
void lamp_pwm_set(LampPwm *,bool,uint16_t,uint16_t);
void lamp_pwm_set_ramp(LampPwm *,bool,uint16_t,uint16_t,uint32_t);
void lamp_pwm_tick(LampPwm *);
#endif
#endif
