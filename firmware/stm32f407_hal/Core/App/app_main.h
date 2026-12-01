#ifndef APP_MAIN_H
#define APP_MAIN_H
#include "stm32f4xx_hal.h"
HAL_StatusTypeDef app_main_init(void);
void app_main_tick(void);
void app_uart_rx_event(UART_HandleTypeDef *,uint16_t);
void app_uart_error(UART_HandleTypeDef *);
#endif
