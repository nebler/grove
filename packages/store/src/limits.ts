export const PUSH_BYTES = 1 << 30;
export const FETCH_BYTES = 2 ** 32;
export const MAX_FILE_BYTES = 32 << 20;
export const READ_BYTES = 2 * MAX_FILE_BYTES;
export const fileLimit = (maxFileBytes: number) => Math.min(maxFileBytes, MAX_FILE_BYTES);
export const deflateBound = (bytes: number) => bytes + Math.floor(bytes / 4096) + Math.floor(bytes / 16384) + Math.floor(bytes / 2 ** 25) + 13;
export const REACH_BYTES = 256 << 20;
export const DEFAULT_METER_ITEMS = 1 << 18;
export const FETCH_ITEMS = 1 << 20;

export const BASE_BYTES = 16 << 20;
export const STEP_BYTES = 8 << 20;
export const FEED_BYTES = 1 << 20;
export const CHECK_BYTES = 64 << 20;
export const WALK_BYTES = 64 << 20;
export const SELECT_BYTES = 256 << 20;
export const GC_WALK_BYTES = 256 << 20;
export const GC_PLAN_BYTES = 256 << 20;
export const PUSHED_BODY_BYTES = 64 << 20;
export const FIRST_ANSWER_BUFFER_BYTES = 64 << 10;
export const SINGLE_BODY_BUFFER_BYTES = 64 << 20;

export const REQUEST_WAIT_MS = 10_000;
export const CLONE_WAIT_MS = 25_000;
export const GC_WAIT_MS = 15_000;
export const DRAIN_DEADLINE_MS = 5_000;
export const FETCH_BODY_TIMEOUT_MS = 10_000;
export const PUSH_BODY_TIMEOUT_MS = 8 * 60_000;
export const PUSH_IDLE_TIMEOUT_MS = 30_000;
export const STREAM_IDLE_MS = 30_000;

export const PUSH_BATCH_BYTES = 8 << 20;
export const PUSH_HELD_BYTES = 16 << 20;
export const READ_BACK_ROWS = 4;
export const PACK_INDEX_ENTRY_BYTES = 136;
export const PUSH_OBJECTS_IN_FLIGHT = 3;
export const OBJECT_INSERT_ROWS = 200;
export const EDIT_BYTES = 64 << 20;
export const EXISTING_TREE_BYTES = 8 << 20;
export const EDITED_DIR_BYTES = 384;
export const EDITED_ENTRY_BYTES = 384;
export const EDITED_ID_BYTES = 128;
export const ENCODED_ENTRY_BYTES = 160;

export const READ_BATCH_IDS = 400;
export const RUN_BYTES = 8 << 20;
export const CHUNK_BYTES = 256 << 10;
export const CHUNK_CACHE_BYTES = 8 << 20;
export const OBJECT_CACHE_BYTES = 8 << 20;
export const CACHED_OBJECT_BYTES = 256 << 10;
export const CHUNK_GROUP = RUN_BYTES / CHUNK_BYTES;
export const CHUNK_WRITE_ROWS = PUSH_BATCH_BYTES / CHUNK_BYTES;
export const CHUNK_DELETE_ROWS = 256;
export const DIRECT_READ_CHUNKS = 4;
export const WHOLE_CHUNK_ENTRIES = 8;
export const WHOLE_CHUNK_BYTES = CHUNK_BYTES / 8;
export const CHAIN_ROWS_PER_ENTRY = 16;
export const CHAIN_ROW_BYTES = 256;
export const SEND_WINDOW_OBJECTS = 1 << 16;
export const STREAM_READ_CHUNKS = 4;
export const LOCATED_INSERT_ROWS = 2000;
export const LOCATED_PAGE_ROWS = 2000;
export const INLINE_OBJECT_BYTES = Math.floor(RUN_BYTES / READ_BATCH_IDS);
export const REF_PAGE_ROWS = 2000;
export const PARENT_ROW_BYTES = 150;
export const DELTA_BASE_BATCH_IDS = 4096;
export const ANCESTOR_PAGE_IDS = 4096;

export const GC_PAGE_ROWS = 2000;
export const GC_DELETE_BATCH_BYTES = 32 << 20;
export const GC_DELETE_BATCH_ROWS = 500;
export const SMALL_PACK_BYTES = 1 << 20;
export const JOIN_PACKS = 16;
export const REPACK_BYTES = 64 << 20;
export const REPACK_ROWS = 1 << 20;
export const REPACK_PACKS = 256;

export const TAG_COMPRESSED_PREFIX_BYTES = 256;
export const TAG_INFLATED_HEADER_BYTES = 64;
export const ZLIB_CHUNK_BYTES = 1 << 20;

export const MAX_LOG_COMMITS = 1000;
export const SKIP_PAGE_COMMITS = 4096;
export const MAX_TAG_CHAIN_DEPTH = 100;
export const MAX_PATH_BYTES = 4096;
export const MAX_REF_NAME_BYTES = 4096;

export const NEGOTIATION_BYTES = 8 << 20;
export const MAX_HAVE_IDS = 256;
export const MAX_PKT_LINE_PAYLOAD_BYTES = 65516;
export const MAX_PKT_LINE_BYTES = 65520;
export const PREFIX_FIRST_BYTES = 4 << 10;
export const SIDEBAND_BATCH_BYTES = 1 << 20;
export const STATUS_REASON_CHARS = 4096;
export const UPLOAD_ERROR_CHARS = 1000;

export const NO_LIMIT_BYTES = Number.MAX_SAFE_INTEGER;
export const NO_LIMIT_OBJECTS = 2 ** 32 - 1;
