#pragma once

/*
 * wire_clamp.h — make an inbound frame fit the panel's static nanopb buffers.
 *
 * nanopb fails the WHOLE decode when one static field overflows: a string
 * longer than its `max_size` ("string overflow") or a repeated field with more
 * elements than its `max_count` ("array overflow"). One long assistant reply
 * therefore used to drop an entire chat window, and one long face string an
 * entire face. `wire_clamp` walks the encoded message against the generated
 * descriptors — including callback-decoded submessages such as
 * `ChatSnapshot.entries` and `FaceUpdateMsg.components`, whose elements are
 * decoded into static structs too — and re-encodes it with every such string
 * cut to fit (on a UTF-8 boundary) and every such array cut to its capacity.
 * Everything else is copied byte-for-byte.
 *
 * A cut value is a truncated value: fine for text a person reads, useless for
 * an id something compares. Ids therefore still need a bound that holds them
 * whole (see nanopb.options).
 *
 * Needs only the nanopb runtime and the generated descriptors, so
 * `test/test_wire_clamp.c` runs it under a host compiler.
 */

#include <stddef.h>
#include <stdint.h>

#include <pb.h>

/**
 * Clamp the encoded message `bytes[0..*len)` of type `desc`.
 *
 * @return `bytes` itself when nothing needed cutting (the common case — no
 *   allocation); otherwise a malloc'd copy the caller frees, with `*len`
 *   updated. NULL when the bytes are not a well-formed message or the copy
 *   cannot be allocated — the frame was undecodable either way.
 */
const uint8_t *wire_clamp(const uint8_t *bytes, size_t *len, const pb_msgdesc_t *desc);
