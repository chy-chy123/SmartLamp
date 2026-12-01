#ifndef LAMP_PROTOCOL_H
#define LAMP_PROTOCOL_H
#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
typedef enum {MANUAL, AUTO, FOCUS, NIGHT} LampMode;
typedef struct {
    bool power, presence, alarm, armed;
    uint16_t bright, cct, lux, target_lux;
    LampMode mode;
} LampState;
typedef struct { char line[96]; size_t length; bool overflow; } ProtocolRx;
typedef void (*ProtocolTx)(const char *, void *);
void protocol_feed(ProtocolRx *, LampState *, const uint8_t *, size_t, ProtocolTx, void *);
bool protocol_parse(LampState *, const char *, char *, size_t);
int protocol_telemetry(const LampState *, char *, size_t);
const char *protocol_mode_name(LampMode);
#endif
