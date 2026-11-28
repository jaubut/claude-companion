-- Milestone 1: Native SwiftUI + PencilKit Canvas SQLite WAL Event Store
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS canvases (
    canvas_id TEXT PRIMARY KEY,
    lane_id TEXT NOT NULL,
    title TEXT NOT NULL,
    latest_seq INTEGER NOT NULL DEFAULT 0,
    snapshot_json TEXT NOT NULL,
    snapshot_seq INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS canvas_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    canvas_id TEXT NOT NULL,
    lane_id TEXT NOT NULL,
    event_id TEXT NOT NULL UNIQUE,
    actor TEXT NOT NULL,
    type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (canvas_id) REFERENCES canvases(canvas_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS canvas_assets (
    asset_id TEXT PRIMARY KEY,
    canvas_id TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    byte_size INTEGER NOT NULL,
    storage_path TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (canvas_id) REFERENCES canvases(canvas_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_canvas_events_canvas_seq ON canvas_events(canvas_id, seq);
CREATE INDEX IF NOT EXISTS idx_canvas_events_lane_seq ON canvas_events(lane_id, seq);
CREATE INDEX IF NOT EXISTS idx_canvases_lane ON canvases(lane_id);
