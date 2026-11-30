#pragma once

/*
 * offline_queue.h — fixed-capacity RAM FIFO for chat text typed while the
 * socket is down (R5d). `transport_send_chat_input` fills it;
 * `offline_queue_flush_on_connect` drains it head-first on reconnect.
 *
 * Freestanding on purpose (<stdbool.h>/<stddef.h> only, no ESP-IDF, no
 * nanopb): `test/test_offline_queue.c` compiles this module directly under a
 * host compiler. It used to re-declare the ring buffer and then test its own
 * copy, which proved only that the copy was self-consistent.
 *
 * Oldest-wins-eviction: a full queue drops its head to make room, so the most
 * recent messages are the ones that survive a long outage.
 */

#include <stdbool.h>
#include <stddef.h>

#define OFFLINE_QUEUE_CAP 8
#define OFFLINE_QUEUE_MAX_TEXT 1024
/* Static-asserted against MOUMANTAI_MAX_ID_LEN in transport.c — this header
 * stays free of the nanopb include chain that constant lives behind. */
#define OFFLINE_QUEUE_MAX_SESSION 64
#define OFFLINE_QUEUE_MAX_MSGID 40

/** Append one entry. Returns false (and queues nothing) when `text` or
 *  `client_msg_id` is NULL or any argument would not fit its buffer. */
bool offline_queue_enqueue(const char *scope, const char *text, const char *client_msg_id);

/** Entries currently queued, 0..OFFLINE_QUEUE_CAP. */
size_t offline_queue_size(void);

/** Read entry `idx` counting from the oldest. Out-params are borrowed and
 *  valid until the next mutation. Returns false when `idx >= size`. */
bool offline_queue_peek(size_t idx, const char **out_scope, const char **out_text, const char **out_client_msg_id);

/** Drop the oldest entry. Returns false when the queue is empty. */
bool offline_queue_pop_head(void);

/** Drop everything. */
void offline_queue_clear(void);
