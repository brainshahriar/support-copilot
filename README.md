# Support Copilot

A retrieval-augmented generation (RAG) chat assistant. Upload documents (PDF, Word, Markdown, text, CSV), ask questions in a chat, and get answers that are **grounded in those documents**, cited to the file and page they came from, and streamed to the browser as they are written. If the documents don't contain the answer, it says so instead of guessing.

![Support Copilot answering questions from five uploaded documents, each answer cited to its source](docs/screenshot.png)

## Features

- **Answers with citations and confidence.** Every answer lists the documents it used and a high/medium/low confidence rating. A citation can only point to text that was actually retrieved.
- **Grounded, with an honest "I don't know".** The model is instructed to answer only from the retrieved text. Questions the documents can't answer are declined (measured below).
- **Streaming responses** over Server-Sent Events, with a Stop button that also cancels the model call, so you don't pay for text nobody reads.
- **Conversations that remember.** Follow-up questions work ("and the place?"): they are rewritten into standalone search queries. Long chats are summarised so the prompt stays small.
- **Documents belong to a chat.** Each chat searches only its own uploads, and deleting a chat removes its files, chunks and messages.
- **Five file formats:** PDF, DOCX, TXT, Markdown, CSV (each CSV row becomes a self-contained line with its column names).
- **Protected against overload:** per-visitor and site-wide rate limits (Redis), retry with exponential backoff and jitter for Gemini errors, a time limit on every model call, and an answer-length cap.
- **Observable:** structured JSON logs with a request ID on every line and in every server error, daily-rotating log files, and token usage per answer.
- **Measured:** an evaluation suite (below) scores retrieval, correctness, citations and groundedness.

## Architecture

```mermaid
flowchart LR
    B["Browser<br/>Next.js"] -- "chat (SSE) / upload / history" --> A["Express API"]
    A -- "per-visitor + daily limits" --> R[("Redis")]
    A -- "recent-message cache" --> R
    A -- "conversations, messages" --> P[("PostgreSQL")]
    A -- "vector search" --> C[("Chroma")]
    A -- "embeddings + answers" --> G["Google Gemini"]
```

**Ingestion** (on upload): `file → loader (PDF/DOCX/TXT/MD/CSV) → text splitter (1000 chars, 200 overlap) → Gemini embeddings → Chroma`. Every chunk is stored with its source file, page and the conversation it belongs to.

**Answering** (on each question):

```mermaid
flowchart TD
    Q["Question"] --> W["Rewrite follow-ups into a standalone query"]
    W --> S["Embed the query, search Chroma<br/>top 4 chunks, this chat's documents only"]
    S --> P["Prompt = rules + conversation summary<br/>+ retrieved chunks + recent messages"]
    P --> M["Gemini returns JSON:<br/>answer, sources, confidence"]
    M --> V["Validate against a Zod schema<br/>drop citations that were not retrieved"]
    V --> O["Stream to the browser,<br/>save to Postgres, update Redis"]
```

## Quick start (Docker)

Requires Docker Desktop and a [Gemini API key](https://aistudio.google.com/apikey).

```bash
cp server/.env.example server/.env      # then put your key in GOOGLE_API_KEY
docker compose --profile app up --build
```

Open **http://localhost:3000**. This starts five containers: the frontend, the API, and Chroma, PostgreSQL and Redis. The API waits until the three databases report healthy.

```bash
docker compose --profile app down       # stop (data is kept in Docker volumes)
docker compose --profile app down -v    # stop and delete all data
docker compose --profile app logs -f server
```

The images are multi-stage builds ([server/Dockerfile](server/Dockerfile), [client/Dockerfile](client/Dockerfile)): the final server image holds only production dependencies and source, runs as a non-root user, contains no secrets (`.env` is excluded from the build and passed at run time), and has a health check. `NEXT_PUBLIC_API_URL` is baked into the frontend at build time (it is the address the *browser* uses), so if you change the API's public address, rebuild with `NEXT_PUBLIC_API_URL=https://... docker compose --profile app up --build`.

## Development setup

Run only the databases in Docker, and the two apps on your machine with auto-reload:

```bash
docker compose up -d                    # Chroma, PostgreSQL, Redis (no app containers)

cd server && npm install && cp .env.example .env    # add GOOGLE_API_KEY
npm run dev                             # API on http://localhost:4000

cd client && npm install && cp .env.example .env.local
npm run dev                             # frontend on http://localhost:3000
```

Useful commands in `server/`:

| Command | What it does |
|---|---|
| `npm run eval` | Run the evaluation suite (see below) |
| `npm run logs` / `npm run logs:errors` | Follow the log file, pretty-printed (all / warnings and errors only) |
| `npm run ingest <file>` | Ingest a file from the command line (belongs to no chat) |
| `npm run search "question"` | Show which chunks a question retrieves, with distances |
| `npm run ask "question"` | Ask a question from the terminal |
| `npm run inspect` | Show what is stored in Chroma |

## Configuration

All in `server/.env` (see [server/.env.example](server/.env.example) for the full list).

| Variable | Purpose |
|---|---|
| `GOOGLE_API_KEY` | Gemini API key (required) |
| `GEMINI_CHAT_MODEL`, `GEMINI_EMBEDDING_MODEL` | Which Gemini models to use. Changing the embedding model requires re-uploading documents |
| `RATE_LIMIT_CHAT_PER_MINUTE`, `RATE_LIMIT_UPLOAD_PER_MINUTE`, `DAILY_CHAT_LIMIT`, ... | Per-visitor and site-wide limits |
| `GEMINI_TIMEOUT_MS`, `GEMINI_MAX_OUTPUT_TOKENS` | Time limit per model call, and longest single answer |
| `LOG_LEVEL` | `debug`, `info`, `warn` or `error` |
| `TRUST_PROXY` | Set to the number of proxies in front of the API, so each visitor keeps their own rate limit |

## Design decisions

**Chunking: 1000 characters, 200 overlap.** Small enough that a retrieved chunk is mostly relevant, large enough to keep a fact together with its context; the overlap means a sentence cut at a boundary still appears whole in one of the two chunks. This is a starting point, not a tuned value: change it in `server/src/rag/ingest.js` and run `npm run eval` to see the effect. CSV files are loaded so that each row is one line carrying its column names, because a row cut out of a table without its headers is meaningless to the model.

**Grounding prompt.** The system prompt tells the model to use only the supplied context, to reply with a fixed sentence when the context doesn't contain the answer, and to treat the conversation history only as a way to resolve words like "it". The fixed sentence is also a signal to the code, which then returns no citations. This is an *instruction*, not a guarantee: the code can verify the answer's format and that every citation points at retrieved text, but it cannot verify that the answer text is true. That is what the evaluation measures.

**Structured output.** The model must return JSON matching a Zod schema (answer, sources, confidence), which is validated (with one retry) before reaching the client. Gemini's structured output returns one complete object, which would defeat streaming, so the server parses the *unfinished* JSON as it arrives and streams the growing `answer` text, then sends the validated result at the end.

**Streaming with `fetch`, not `EventSource`.** `EventSource` only supports GET requests; the question travels in a POST body, so the client reads the response stream directly.

**Three stores, each for what it is good at.** Chroma for vector similarity; PostgreSQL as the permanent record of conversations; Redis for what is fast and disposable (recent-message cache, rate-limit counters). If Redis is down the app slows down but keeps working; the rate limiter falls back to in-memory counters.

**Documents are scoped to the conversation.** Chunks are tagged with a `conversationId` and every search filters on it, so a document uploaded in one chat can never appear in another.

**Rate limits and retries are separate concerns.** Limits protect *this* server and its Gemini quota from visitors; retry with backoff protects visitors from Gemini's hiccups. A call that hangs is worse than one that fails, so every attempt has a time limit.

## Known limitations

- **Questions about a whole table fail.** Totals, counts and maximums over a CSV need every row, but retrieval returns only four chunks, and language models are unreliable at arithmetic even with every row in front of them. The evaluation scores this at 0/3. The planned fix is to compute such answers on the server over the full table.
- **No user accounts.** Rate limits are per IP address, and anyone who can reach the API can see its chats. It is built for local use and learning, not for exposing publicly as is.
- **Gemini free-tier quotas.** Large uploads are slow (one embedding request per chunk), and Google's models are sometimes overloaded; the app retries, then tells the user to try again.
- **Not deployed.** It runs anywhere Docker runs. Logs are JSON on stdout when `NODE_ENV=production`, which log collectors such as CloudWatch read directly.
- **Unsupported:** scanned (image-only) PDFs, old `.doc`, `.xlsx`, `.pptx`, images.

## Project layout

```
client/                  Next.js frontend (chat, sidebar, upload)
server/
  src/rag/               loaders, chunking, vector store, answer chain, retry
  src/routes/            chat (SSE), ingest, conversations
  src/conversations/     history store (Postgres + Redis), summarisation
  src/middleware/        rate limits, error handling
  src/db/                Postgres and Redis clients, schema.sql
  eval/                  evaluation questions, documents, runner
docker-compose.yml       databases (+ app containers with --profile app)
```

## Evaluation

The pipeline is measured against a fixed set of **33 questions** with known answers ([server/eval/questions.json](server/eval/questions.json)), run over a small fictional document set in five formats ([server/eval/documents/](server/eval/documents/)). 5 of the questions are deliberately **not** answerable from the documents; the correct behaviour is "I don't know".

```bash
cd server && npm run eval            # ingests the eval documents, runs every question, writes eval/results.json
```

Latest run: `gemini-3.5-flash-lite` (chat), `gemini-embedding-2` (embeddings), top-4 retrieval, 1000-character chunks with 200 overlap.

| Metric | Result | Measured over |
|---|---|---|
| Retrieval hit rate: right document in the top-4 chunks | **100%** | 28 answerable questions |
| Retrieval hit rate: chunk containing the answer in the top-4 | **92.9%** | 28 answerable questions |
| Answer correctness | **89.3%** | 28 answerable questions |
| Citation accuracy (cites the right document) | **100%** | correct answers |
| Groundedness (every claim supported by the retrieved text, judged by an LLM) | **100%** | answers that assert something |
| Correctly answers "I don't know" | **100%** | 5 unanswerable questions |
| Overall accuracy | **90.9%** | 33 questions |

| Category | Passed | Accuracy |
|---|---|---|
| lookup | 18/18 | 100% |
| paraphrase | 4/4 | 100% |
| aggregate | 2/2 | 100% |
| multi-fact | 1/1 | 100% |
| unanswerable | 4/4 | 100% |
| adversarial | 1/1 | 100% |
| aggregate-large | 0/3 | 0% |

### What the evaluation shows

- **Looking up a fact works well.** Lookups, paraphrased questions and questions that must be declined all pass, and every correct answer cites the right document.
- **Questions about a whole table fail.** The three `aggregate-large` questions (a total, a maximum and a count over a 60-row table) all fail: retrieval returns only 4 chunks, which hold a fraction of the rows. One answer was confidently wrong (it reported 1231 where the largest value is 1234), and the groundedness check did not catch it, because 1231 *is* in the retrieved text. Groundedness measures whether an answer is supported by the retrieved text, not whether it is correct, so correctness has to be measured separately.
- **Known limitation, planned fix:** totals, counts and maximums over a table should be computed by the server on the full table rather than estimated by the model from a few chunks.
