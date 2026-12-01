#include "pid_lux.h"
#include <math.h>
static float clamp(float u) {return u<5.f?5.f:u>100.f?100.f:u;}
void pid_lux_reset(PidLux *p,float output) {p->output=clamp(output);p->prev=p->prev2=0;}
float pid_lux_step(PidLux *p,float target,float measured) {
    if (!isfinite(target)||!isfinite(measured)) return p->output;
    float e=target-measured;
    if (fabsf(e)>=15.f) {
        float delta=0.008f*(e-p->prev)+0.04f*e+0.0005f*(e-2*p->prev+p->prev2);
        /* No accumulating integral state beyond the saturated output. */
        p->output=clamp(p->output+delta);
    }
    p->prev2=p->prev;p->prev=e;
    return p->output;
}
