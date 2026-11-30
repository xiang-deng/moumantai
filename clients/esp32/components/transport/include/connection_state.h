#pragma once

/*
 * connection_state.h — the transport's socket-lifecycle enum, on its own.
 *
 * Split out of transport_limits.h so a consumer that only needs to name a
 * connection state does not pull the nanopb generated headers in behind it
 * (transport_limits.h needs them for the VoiceStateValue alias). That include
 * chain is why `display_state.h` was unreachable from a host-mode test.
 * transport_limits.h re-exports this, so nothing that already includes it
 * needs to change.
 */

typedef enum {
    CONN_DISCONNECTED = 0,
    CONN_CONNECTING,
    CONN_CONNECTED,
    CONN_HELLO_SENT,
    CONN_SESSION_ACTIVE,
} connection_state_t;
