-- Applied automatically when the server starts. Safe to run repeatedly.

CREATE TABLE IF NOT EXISTS conversations (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- LLM-written summary of the oldest messages, once the conversation gets long (see summarize.js).
  summary          text,
  -- How many of the oldest messages the summary covers. Messages after these are sent verbatim.
  summarized_count integer     NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS messages (
  id              bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation_id uuid        NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  role            text        NOT NULL CHECK (role IN ('user', 'assistant')),
  content         text        NOT NULL,
  -- Assistant messages only: the citations and confidence from Step 10.
  sources         jsonb,
  confidence      text        CHECK (confidence IN ('high', 'medium', 'low')),
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- Every read is "the messages of one conversation, in order".
CREATE INDEX IF NOT EXISTS messages_conversation_id_idx ON messages (conversation_id, id);

-- PDFs uploaded into a conversation. Their chunks live in Chroma, tagged with the same
-- conversation_id, so each chat only searches its own documents.
CREATE TABLE IF NOT EXISTS documents (
  id              bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation_id uuid        NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  filename        text        NOT NULL,
  pages           integer     NOT NULL,
  chunks          integer     NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (conversation_id, filename) -- re-uploading a file replaces it
);
