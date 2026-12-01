#include "alarm_mgr.h"
#include "stm32f4xx_hal.h"
void alarm_mgr_tick(bool alarm,bool armed) {
    uint32_t t=HAL_GetTick();
    HAL_GPIO_WritePin(GPIOC,GPIO_PIN_4,alarm && t%600<300?GPIO_PIN_SET:GPIO_PIN_RESET);
    HAL_GPIO_WritePin(GPIOC,GPIO_PIN_5,(alarm?t%250<125:armed && t%1000<200)?GPIO_PIN_SET:GPIO_PIN_RESET);
}
