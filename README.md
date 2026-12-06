# Support Copilot

Support Copilot is a retrieval-augmented generation (RAG) chat assistant that answers questions from documents you upload. It splits documents into chunks, stores their embeddings in a vector database, retrieves the passages most relevant to each question, and generates a grounded answer that cites the source document and page, streamed to the browser as it is written.

## Stack

- **Node.js** + **Express** — API server
- **LangChain.js** — RAG pipeline
- **Chroma** — vector database
- **Google Gemini** — chat model and embeddings
- **Next.js** — chat frontend
