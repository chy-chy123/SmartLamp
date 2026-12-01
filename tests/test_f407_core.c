#include "protocol.h"
#include "lamp_pwm.h"
#include "pid_lux.h"
#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <string.h>

static char reply[64];
static void tx(const char *s,void *ctx) {(void)ctx;snprintf(reply,sizeof reply,"%s",s);}
static void check(LampState *s,const char *cmd,const char *expected) {
    protocol_parse(s,cmd,reply,sizeof reply);
    assert(!strcmp(reply,expected));
}
int main(void) {
    LampState s={.power=true,.bright=75,.cct=4200,.target_lux=500,.mode=AUTO};
    check(&s,"CMD:1:POWER:0","ACK:1:OK\n");assert(!s.power);
    check(&s,"CMD:2:BRIGHT:100","ACK:2:OK\n");assert(s.bright==100 && s.mode==MANUAL);
    check(&s,"CMD:3:CCT:6500","ACK:3:OK\n");assert(s.cct==6500);
    check(&s,"CMD:4:MODE:FOCUS","ACK:4:OK\n");assert(s.mode==FOCUS && s.cct==5200 && s.target_lux==600);
    check(&s,"CMD:5:TARGET_LUX:800","ACK:5:OK\n");assert(s.target_lux==800);
    check(&s,"CMD:6:ALARM:1","ACK:6:OK\n");assert(s.alarm);
    check(&s,"CMD:7:ARM:1","ACK:7:OK\n");assert(s.armed);
    check(&s,"CMD:8:PING","ACK:8:PONG\n");
    check(&s,"CMD:9:BRIGHT:101","ERR:9:OUT_OF_RANGE\n");assert(s.bright==100);
    check(&s,"CMD:10:CCT:2699","ERR:10:OUT_OF_RANGE\n");
    check(&s,"CMD:11:MODE:BAD","ERR:11:OUT_OF_RANGE\n");
    check(&s,"CMD:12:POWER:2","ERR:12:OUT_OF_RANGE\n");
    check(&s,"CMD:13:PING:0","ERR:13:BAD_FORMAT\n");
    check(&s,"CMD:14:BRIGHT:1x","ERR:14:BAD_FORMAT\n");
    check(&s,"CMD:15:TARGET_LUX:999999999999999999999","ERR:15:OUT_OF_RANGE\n");
    ProtocolRx rx={0};
    const char *part="CMD:16:PO";
    protocol_feed(&rx,&s,(const uint8_t*)part,strlen(part),tx,NULL);
    part="WER:1\n";
    protocol_feed(&rx,&s,(const uint8_t*)part,strlen(part),tx,NULL);
    assert(s.power && !strcmp(reply,"ACK:16:OK\n"));
    char tel[160];
    assert(protocol_telemetry(&s,tel,sizeof tel)>0);
    assert(!strcmp(tel,"TEL:power=1,bright=100,cct=5200,lux=0,target_lux=800,mode=FOCUS,presence=0,alarm=1,armed=1\n"));
    check(&s,"CMD:17:MODE:NIGHT","ACK:17:OK\n");
    assert(s.mode==NIGHT && s.cct==2700 && s.bright==18);
    PresenceCtrl radar={0};
    presence_step(&s,&radar,false,UINT32_MAX-1000u);
    presence_step(&s,&radar,false,58899u);
    assert(s.power);
    assert(presence_step(&s,&radar,false,58999u));
    assert(!s.power && radar.auto_off_by_presence);
    assert(presence_step(&s,&radar,true,59000u) && s.power);
    presence_step(&s,&radar,false,60000u);
    presence_step(&s,&radar,false,120000u);
    assert(!s.power && radar.auto_off_by_presence);
    check(&s,"CMD:18:POWER:0","ACK:18:OK\n");
    presence_step(&s,&radar,true,120001u);
    assert(!s.power && !radar.auto_off_by_presence);
    float warm,cool;
    const float flux=powf(0.8f,2.2f);
    for(uint16_t cct=2700;cct<=6500;cct+=1900) {
        lamp_pwm_compute_duties(true,80,cct,&warm,&cool);
        assert(fabsf(warm+cool-flux)<0.0001f);
        assert((cct!=2700 || cool==0) && (cct!=6500 || warm==0));
    }
    lamp_pwm_compute_duties(false,80,4600,&warm,&cool);
    assert(warm==0 && cool==0);
    PidLux pid;pid_lux_reset(&pid,50);
    assert(pid_lux_step(&pid,500,486)==50);
    for(int i=0;i<100;++i) {
        float u=pid_lux_step(&pid,500,35+8*pid.output);
        assert(u>=5 && u<=100);
    }
    assert(fabsf(500-(35+8*pid.output))<15);
    for(int i=0;i<100;++i)assert(pid_lux_step(&pid,800,0)<=100);
    assert(pid.output==100);
    for(int i=0;i<100;++i)assert(pid_lux_step(&pid,100,1000)>=5);
    assert(pid.output==5);
    puts("PASS: protocol commands, ranges, fragmented line, telemetry, modes, presence, PWM conservation, PID deadband/step/saturation");
    return 0;
}
