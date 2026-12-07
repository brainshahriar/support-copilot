# Support Copilot

Support Copilot is a retrieval-augmented generation (RAG) chat assistant that answers questions from documents you upload. It splits documents into chunks, stores their embeddings in a vector database, retrieves the passages most relevant to each question, and generates a grounded answer that cites the source document and page, streamed to the browser as it is written.

## Stack

- **Node.js** + **Express** — API server
- **LangChain.js** — RAG pipeline
- **Chroma** — vector database
- **Google Gemini** — chat model and embeddings
- **Next.js** — chat frontend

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
