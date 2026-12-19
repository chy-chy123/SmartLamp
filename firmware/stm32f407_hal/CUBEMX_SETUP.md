# STM32F407 CubeMX + HAL integration

The generated CubeMX project/HAL drivers are not checked in here. Target board:
**LCSC SkyStar (立创·天空星) STM32F407VET6 (Youth) / STM32F407VGT6 (Pro)**.
The frozen pin map avoids all SkyStar onboard peripherals (`PA0` KEY, `PB2` LED,
Pro `PA4..PA7` W25Q128 SPI Flash, `PC8..PC12/PD2` SDIO TF card) so both variants
share one PCB and one firmware. Visually verify the HSE crystal (`8.000` MHz on
standard SkyStar F407) before configuring; common ground, logic-level MOSFET inputs only.

1. RCC: HSE crystal according to board (SkyStar F407 standard is **8 MHz**,
   `PLLM = 8`; use `25` only if a variant carries a 25 MHz crystal),
   PLLN=336, PLLP=2, PLLQ=7. SYSCLK 168 MHz, AHB /1,
   APB1 /4 (42 MHz), APB2 /2 (84 MHz); TIM3/TIM4 clocks 84 MHz.
   Enable SWD PA13/PA14; choose CubeMX voltage scaling and flash wait states
   for 168 MHz.
2. TIM4 PWM CH1 PD12 warm / CH2 PD13 cool (AF2): prescaler 0, ARR 4199,
   PWM mode 1 active high, initial pulse 0, ARR preload enabled.
   84 MHz / 4200 = 20 kHz. Do not drive LED directly from GPIO.
3. TIM3 encoder PC6 (CH1) / PC7 (CH2) (AF2): encoder TI1+TI2, ARR 65535, prescaler 0,
   both input filters ~8, no prescale, rising polarity. PB0: GPIO_Input (Pull-Up).
   Firmware polls and debounces short (30 ms minimum) and long (800 ms)
   presses; no EXTI interrupt is needed.
4. USART1 PA9 TX/PA10 RX and USART2 PA2 TX/PA3 RX: asynchronous
   115200 8N1, no flow control. Add RX DMA circular, byte alignment,
   memory increment, enable HT/TC and global USART IRQ for IDLE. CubeMX
   selects nonconflicting RX streams (USART1 DMA2 Stream2 Ch4,
   USART2 DMA1 Stream5 Ch4). Enable UART error and DMA IRQ handlers.
   Use recent HAL supporting HAL_UARTEx_ReceiveToIdle_DMA.
5. I2C1 PB6 SCL/PB7 SDA: AF open-drain 400 kHz. With power off, measure
   the parallel pull-up resistance of each line to 3.3 V before fitting
   external resistors. Do not add pull-ups if already within 1.5–4.7 kΩ.
   BH1750 0x23, SSD1306 0x3C,
   optional INA219 0x40 (not currently sampled).
6. PB12 LD2410C OUT input pulldown, PC4 active-high buzzer module,
   PC5 status LED push-pull output low at startup. Enable GPIO clocks.
7. Add Core/App directory to source build and include search path,
   link libm (powf). After all MX_*_Init calls in USER CODE call
   app_main_init(), check HAL_OK or call Error_Handler(); call
   app_main_tick() continuously in the while-loop USER CODE region.
   Include app_main.h. Forward callbacks below (no HAL_Delay):

   void HAL_UARTEx_RxEventCallback(UART_HandleTypeDef *h, uint16_t size) {
       app_uart_rx_event(h, size);
   }
   void HAL_UART_ErrorCallback(UART_HandleTypeDef *h) {
       app_uart_error(h);
   }

   Callback copies newly received DMA bytes to an independent ring per
   USART, main-loop feeds parser, ACK queues are per originating UART and transmitted with UART IT before scheduling telemetry. Check
   debugger variable io_errors for bus/UART faults. A failed BH1750 read
   leaves the previous measured Lux unchanged and suspends PID until
   successful reinitialization and reading.

8. Initial bring-up with LED power disconnected: scope TIM4 outputs (`PD12/PD13`),
   exercise all 8 CMD types on both UARTs, validate immediate ACK/ERR,
   periodic TEL, knob and button, OLED and presence; measure ACK latency
   under combined telemetry/display load, PWM frequency and 300 ms ramp.
   Verify the <10 ms ACK target under normal I2C operation on hardware.
   Measure bus-fault and timeout cases separately; current bounded HAL
   transfers and scheduling are not a measured hardware timing guarantee.

## PC test
From project root with a C99 compiler:

    gcc -std=c99 -Wall -Wextra -Werror -DLAMP_PWM_HOST_TEST -I firmware/stm32f407_hal/Core/App tests/test_f407_core.c firmware/stm32f407_hal/Core/App/protocol.c firmware/stm32f407_hal/Core/App/pid_lux.c firmware/stm32f407_hal/Core/App/lamp_pwm.c -lm -o tests/f407_core_test.exe
    ./tests/f407_core_test.exe

Host tests exercise parser, mode/presence state, PID and the PWM calculation; CubeMX build and board tests
are separate acceptance steps.
