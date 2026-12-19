/* Golden command trajectory, no ADC or light model: compare digital state only. */
#include "protocol.h"
#include <assert.h>
#include <stdio.h>
static LampState lamp={.power=true,.bright=75,.cct=4200,.target_lux=500,.mode=AUTO};
static PresenceCtrl presence;
static void point(unsigned t, bool seated, const char *cmd){
    char reply[48];
    if(cmd)assert(protocol_parse(&lamp,cmd,reply,sizeof reply));
    presence_step(&lamp,&presence,seated,t);
    printf("%u %u %u %u %u %s %u\n",t,lamp.power,lamp.presence,lamp.bright,lamp.cct,
           protocol_mode_name(lamp.mode),lamp.target_lux);
}
int main(void){
    point(0,false,"CMD:1:MODE:MANUAL");
    point(59900,false,NULL);point(60000,false,NULL);point(61000,true,NULL);
    point(62000,false,NULL);point(122000,false,NULL);
    point(122010,false,"CMD:2:POWER:0");point(123000,true,NULL);
    point(123010,true,"CMD:3:POWER:1");
    char reply[48];assert(protocol_parse(&lamp,"CMD:4:BRIGHT:90",reply,sizeof reply));
    point(123020,true,"CMD:5:MODE:NIGHT");point(123030,true,"CMD:6:MODE:FOCUS");
    point(123040,true,"CMD:7:CCT:5300");point(123050,true,"CMD:8:BRIGHT:33");
    return 0;
}
