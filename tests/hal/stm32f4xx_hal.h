#pragma once
#include <stdint.h>
typedef enum {HAL_OK,HAL_ERROR} HAL_StatusTypeDef;
typedef struct {unsigned counter,compare[2];} TIM_HandleTypeDef;
typedef struct {int gState; uint8_t *dma;} UART_HandleTypeDef;
typedef struct {int id;} I2C_HandleTypeDef;
enum {HAL_UART_STATE_READY, TIM_CHANNEL_ALL=3, TIM_CHANNEL_1=0, TIM_CHANNEL_2=1, GPIOB=1,GPIOC=2, GPIO_PIN_0=1, GPIO_PIN_12=4096, GPIO_PIN_4=16,GPIO_PIN_5=32,GPIO_PIN_SET=1,GPIO_PIN_RESET=0};
#define __HAL_TIM_GET_COUNTER(t) ((t)->counter)
#define __HAL_TIM_GET_AUTORELOAD(t) (4199u)
#define __HAL_TIM_SET_COMPARE(t,c,v) ((t)->compare[(c)]=(v))
uint32_t HAL_GetTick(void);
HAL_StatusTypeDef HAL_TIM_Encoder_Start(TIM_HandleTypeDef*,int);
HAL_StatusTypeDef HAL_TIM_PWM_Start(TIM_HandleTypeDef*,int);
HAL_StatusTypeDef HAL_TIM_PWM_Stop(TIM_HandleTypeDef*,int);
HAL_StatusTypeDef HAL_UARTEx_ReceiveToIdle_DMA(UART_HandleTypeDef*,uint8_t*,uint16_t);
HAL_StatusTypeDef HAL_UART_DMAStop(UART_HandleTypeDef*);
HAL_StatusTypeDef HAL_UART_Transmit_IT(UART_HandleTypeDef*,uint8_t*,uint16_t);
HAL_StatusTypeDef HAL_I2C_Master_Transmit(I2C_HandleTypeDef*,int,uint8_t*,uint16_t,uint32_t);
HAL_StatusTypeDef HAL_I2C_Master_Receive(I2C_HandleTypeDef*,int,uint8_t*,uint16_t,uint32_t);
int HAL_GPIO_ReadPin(int,int);
void HAL_GPIO_WritePin(int,int,int);
