#ifndef PID_LUX_H
#define PID_LUX_H
typedef struct {float output, prev, prev2;} PidLux;
void pid_lux_reset(PidLux *,float);
float pid_lux_step(PidLux *,float,float);
#endif
