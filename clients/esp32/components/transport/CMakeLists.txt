# Generated nanopb sources are listed EXPLICITLY, not globbed. `file(GLOB ...)`
# is evaluated once at CMake configure time, so a .proto added upstream (the way
# projection.proto and stamp.proto were at T5.5) produced a new .pb.c that the
# already-configured build simply never compiled — link errors, or worse, a
# quietly missing msgdesc. Adding a row here is now part of the proto workflow;
# an existing build tree still needs `idf.py fullclean` once (see spec.md).
set(PROTO_GENERATED_SRCS
    "generated/proto/moumantai/v1/actions.pb.c"
    "generated/proto/moumantai/v1/apps.pb.c"
    "generated/proto/moumantai/v1/chat.pb.c"
    "generated/proto/moumantai/v1/components.pb.c"
    "generated/proto/moumantai/v1/drafts.pb.c"
    "generated/proto/moumantai/v1/dynamic.pb.c"
    "generated/proto/moumantai/v1/enums.pb.c"
    "generated/proto/moumantai/v1/envelope.pb.c"
    "generated/proto/moumantai/v1/lifecycle.pb.c"
    "generated/proto/moumantai/v1/projection.pb.c"
    "generated/proto/moumantai/v1/stamp.pb.c"
)
set(PROTO_GENERATED_GOOGLE
    "generated/proto/google/protobuf/struct.pb.c"
)

idf_component_register(
    # Transport sources:
    #   transport.c     — WS lifecycle + dispatch (subprotocol moumantai.v1.proto)
    #   binary_frame.c  — audio binary frame envelope (typed AudioChunkHeader)
    #   offline_queue.c — RAM FIFO for chat typed while disconnected
    #   proto_encode.c  — outbound ClientMessage encoders
    #   proto_decode.c  — inbound ServerMessage dispatcher (cJSON only inside
    #                     the google.protobuf.Struct face-data helper)
    #   wire_clamp.c    — cuts an inbound frame to fit the static nanopb buffers
    SRCS "transport.c" "binary_frame.c" "offline_queue.c" "proto_encode.c" "proto_decode.c" "wire_clamp.c"
         ${PROTO_GENERATED_SRCS} ${PROTO_GENERATED_GOOGLE}
    INCLUDE_DIRS "include" "generated/proto"
    REQUIRES esp_event json nanopb
    PRIV_REQUIRES esp_websocket_client log config_store
)
