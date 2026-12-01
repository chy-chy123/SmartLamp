#include "bh1750.h"
HAL_StatusTypeDef bh1750_init(I2C_HandleTypeDef *bus) {
    uint8_t power_on=0x01,mode=0x10;
    HAL_StatusTypeDef status=HAL_I2C_Master_Transmit(bus,0x23<<1,&power_on,1,10);
    if(status!=HAL_OK) return status;
    return HAL_I2C_Master_Transmit(bus,0x23<<1,&mode,1,10);
}
HAL_StatusTypeDef bh1750_read(I2C_HandleTypeDef *bus,uint16_t *lux) {
    uint8_t data[2];
    HAL_StatusTypeDef status=HAL_I2C_Master_Receive(bus,0x23<<1,data,2,10);
    if(status==HAL_OK) *lux=(uint16_t)(((uint16_t)data[0]*256u+data[1])*5u/6u);
    return status;
}
