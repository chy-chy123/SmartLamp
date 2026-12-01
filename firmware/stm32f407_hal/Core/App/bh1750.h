#ifndef BH1750_H
#define BH1750_H
#include "stm32f4xx_hal.h"
HAL_StatusTypeDef bh1750_init(I2C_HandleTypeDef *);
HAL_StatusTypeDef bh1750_read(I2C_HandleTypeDef *,uint16_t *);
#endif
