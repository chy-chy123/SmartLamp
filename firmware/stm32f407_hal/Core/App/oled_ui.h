#ifndef OLED_UI_H
#define OLED_UI_H
#include "stm32f4xx_hal.h"
#include "protocol.h"
typedef struct {I2C_HandleTypeDef *bus; uint8_t pixels[1024]; uint8_t page;} OledUi;
HAL_StatusTypeDef oled_ui_init(OledUi *,I2C_HandleTypeDef *);
HAL_StatusTypeDef oled_ui_tick(OledUi *,const LampState *);
#endif
