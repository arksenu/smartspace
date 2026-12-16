import { createRoot, type Root } from "react-dom/client";
import { SearchResults } from "../../components/search/search-results";

interface SearchResult {
  chunkId: string;
  documentId: string;
  content: string;
  similarity: number;
}

declare global {
  interface Window {
    __renderSearchResults?: (content: string, query: string) => void;
  }
}

let root: Root | null = null;

window.__renderSearchResults = (content: string, query: string) => {
  const rootEl = document.getElementById("root");
  if (!rootEl) {
    throw new Error("missing root");
  }
  const result: SearchResult = {
    chunkId: "chunk-1",
    documentId: "doc-1",
    content,
    similarity: 0.92,
  };
  root ??= createRoot(rootEl);
  root.render(
    <SearchResults
      query={query}
      documentTitles={{ "doc-1": "Ingested notes" }}
      results={[result]}
    />
  );
};
