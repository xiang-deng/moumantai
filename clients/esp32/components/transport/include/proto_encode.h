#pragma once

/*
 * proto_encode.h — outbound ClientMessage encoders.
 *
 * Each helper writes a complete `ClientMessage` envelope (typed-oneof,
 * binary protobuf) into the caller-provided buffer. On success, *out_len
 * holds the number of bytes written.
 *
 * Encoded payloads are sent over the WebSocket as binary frames.
 *
 * Buffer sizing: ClientHello + resume credentials + nav intent caps at
 * roughly 700 bytes worst-case; ChatInput caps at ~1.2 KB (per the
 * nanopb.options-derived ChatInput_size of 1221). 4 KB is a safe envelope
 * cap for every variant the ESP32 emits.
 */

#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
#include "cJSON.h"

#ifdef __cplusplus
extern "C" {
#endif

esp_err_t proto_encode_hello(uint8_t *buf, size_t buf_cap, size_t *out_len, const char *current_app_id,
                             const char *current_face_id, const char *device_id);

esp_err_t proto_encode_chat_input(uint8_t *buf, size_t buf_cap, size_t *out_len, const char *scope, const char *text,
                                  const char *client_msg_id);

esp_err_t proto_encode_viewing(uint8_t *buf, size_t buf_cap, size_t *out_len, const char *scope);

esp_err_t proto_encode_reset_conversation(uint8_t *buf, size_t buf_cap, size_t *out_len, const char *scope);

/**
 * Encode an InvokeActionMsg envelope (ClientMessage tag 14). `inputs` (when
 * non-NULL) is walked as a cJSON tree and emitted as a
 * google.protobuf.Struct via a field-by-field encode callback — symmetric
 * with the decode-side struct_fields_cb. NULL emits an empty Struct.
 * Pass a non-NULL `client_command_id` (UUID); it is the host's unit of retry
 * and dedup.
 */
esp_err_t proto_encode_invoke_action(uint8_t *buf, size_t buf_cap, size_t *out_len, const char *face_id,
                                     const char *action_id, const char *client_command_id, const char *app_id,
                                     const cJSON *inputs);

/** Encode ProjectionSnapshotRequest (ClientMessage tag 13). */
esp_err_t proto_encode_projection_snapshot_request(uint8_t *buf, size_t buf_cap, size_t *out_len, const char *scope);

#ifdef __cplusplus
}
#endif
