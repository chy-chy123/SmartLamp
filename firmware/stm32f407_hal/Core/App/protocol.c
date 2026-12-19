#include "protocol.h"
#include <stdio.h>
#include <string.h>
#include <limits.h>

const char *protocol_mode_name(LampMode mode) {
    static const char *names[] = {"MANUAL","AUTO","FOCUS","NIGHT"};
    return (unsigned)mode < 4 ? names[mode] : "MANUAL";
}
/* Decimal only; return -1 for malformed, 0 for overflow, 1 for valid. */
static int number(const char *s, uint32_t *value) {
    uint32_t n = 0;
    if (!*s) return -1;
    for (; *s; ++s) {
        if (*s < '0' || *s > '9') return -1;
        if (n > (UINT32_MAX - (uint32_t)(*s-'0')) / 10u) return 0;
        n = n*10u + (uint32_t)(*s-'0');
    }
    *value = n;
    return 1;
}
bool protocol_parse(LampState *s, const char *line, char *reply, size_t cap) {
    char buf[96], *seqstr, *cmd, *arg;
    uint32_t seq = 0, value = 0;
    const char *error = "BAD_FORMAT";
    const char *status = "OK";
    size_t len = strlen(line);
    if (len >= sizeof buf || strncmp(line,"CMD:",4)) goto fail;
    memcpy(buf,line,len+1);
    seqstr = buf+4;
    cmd = strchr(seqstr, ':');
    if (!cmd) goto fail;
    *cmd++ = 0;
    if (number(seqstr,&seq) != 1) goto fail;
    arg = strchr(cmd, ':');
    if (arg) *arg++ = 0;
    if (!strcmp(cmd,"PING")) {
        if (arg) goto fail;
        status = "PONG";
    } else if (!strcmp(cmd,"MODE")) {
        if (!arg) goto fail;
        unsigned i;
        for (i=0; i<4 && strcmp(arg,protocol_mode_name((LampMode)i)); ++i) {}
        if (i==4) {error="OUT_OF_RANGE"; goto fail;}
        s->mode=(LampMode)i;
        if(s->mode==FOCUS){s->cct=5200;s->target_lux=600;}
        if(s->mode==NIGHT){s->cct=2700;s->bright=18;}
    } else {
        uint32_t low=0, high=1;
        if (!strcmp(cmd,"BRIGHT")) high=100;
        else if (!strcmp(cmd,"CCT")) {low=2700;high=6500;}
        else if (!strcmp(cmd,"TARGET_LUX")) {low=100;high=800;}
        else if (strcmp(cmd,"POWER") && strcmp(cmd,"ALARM") && strcmp(cmd,"ARM")) goto fail;
        if (!arg) goto fail;
        int valid=number(arg,&value);
        if (valid < 0) goto fail;
        if (!valid || value<low || value>high) {error="OUT_OF_RANGE";goto fail;}
        if (!strcmp(cmd,"POWER")) {s->power=(bool)value;s->manual_power_changed=true;}
        else if (!strcmp(cmd,"BRIGHT")) {s->bright=(uint16_t)value;s->mode=MANUAL;}
        else if (!strcmp(cmd,"CCT")) s->cct=(uint16_t)value;
        else if (!strcmp(cmd,"TARGET_LUX")) s->target_lux=(uint16_t)value;
        else if (!strcmp(cmd,"ALARM")) s->alarm=(bool)value;
        else s->armed=(bool)value;
    }
    snprintf(reply,cap,"ACK:%lu:%s\n",(unsigned long)seq,status);
    return true;
fail:
    snprintf(reply,cap,"ERR:%lu:%s\n",(unsigned long)seq,error);
    return false;
}
void protocol_feed(ProtocolRx *rx,LampState *s,const uint8_t *data,size_t n,ProtocolTx tx,void *ctx) {
    char reply[48];
    for (size_t i=0;i<n;++i) {
        char ch=(char)data[i];
        if (ch=='\n') {
            if (rx->overflow) {
                snprintf(reply,sizeof reply,"ERR:0:BAD_FORMAT\n");
            } else {
                if (rx->length && rx->line[rx->length-1]=='\r') --rx->length;
                rx->line[rx->length]=0;
                protocol_parse(s,rx->line,reply,sizeof reply);
            }
            tx(reply,ctx);
            rx->length=0;rx->overflow=false;
        } else if (rx->length < sizeof rx->line-1 && ch>=32 && ch<=126) {
            if (!rx->overflow) rx->line[rx->length++]=ch;
        } else if (ch=='\r' && rx->length < sizeof rx->line-1 && !rx->overflow) {
            rx->line[rx->length++]=ch;
        } else rx->overflow=true;
    }
}
int protocol_telemetry(const LampState *s,char *buf,size_t cap) {
    return snprintf(buf,cap,"%s:power=%u,bright=%u,cct=%u,lux=%u,target_lux=%u,mode=%s,presence=%u,alarm=%u,armed=%u%s\n",
        s->lux_invalid ? "TEL2" : "TEL",
        (unsigned)s->power,(unsigned)s->bright,(unsigned)s->cct,s->lux_invalid ? 0u : (unsigned)s->lux,(unsigned)s->target_lux,
        protocol_mode_name(s->mode),(unsigned)s->presence,(unsigned)s->alarm,(unsigned)s->armed,
        s->lux_invalid ? ",lux_valid=0" : "");
}

void presence_on_manual_power(PresenceCtrl *c) {
    c->timing=false;c->auto_off_by_presence=false;
}
bool presence_step(LampState *s,PresenceCtrl *c,bool present,uint32_t now) {
    if(s->manual_power_changed) {
        presence_on_manual_power(c);s->manual_power_changed=false;
    }
    bool changed=s->presence!=present;
    s->presence=present;
    if(present) {
        c->timing=false;
        if(!s->power && c->auto_off_by_presence) {
            s->power=true;c->auto_off_by_presence=false;return true;
        }
    } else if(s->power) {
        if(!c->timing) {c->timing=true;c->absent_since=now;}
        if(now-c->absent_since>=PRESENCE_OFF_DELAY_MS) {
            s->power=false;c->timing=false;c->auto_off_by_presence=true;return true;
        }
    }
    return changed;
}
