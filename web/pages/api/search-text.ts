import { z } from "zod";
import { withApiHandler } from "@/lib/api-handler";
import { getDb } from "@/lib/db";
import { fetchGeneSuggestions } from "@/lib/suggestions";
import type { SearchSuggestion } from "@/state/SearchSuggestion";

const querySchema = z.object({
  text: z.string().max(100),
  direction: z.enum(["perturbed", "target"]).optional(),
});

// GET so the browser can cache repeat autocomplete queries (e.g. backspace
// to a previously-typed prefix) without a network round trip. The body is
// tiny — gene-symbol prefixes plus an optional direction.
export default withApiHandler(
  {
    methods: ["GET"],
    cache: "read",
    querySchema,
    errorLabel: "search-text",
  },
  ({ query }) => {
    const pageLimit = 8;
    const origText = query.text;
    const searchText = origText.trim().replace(/['"]/g, "");

    if (!searchText) {
      return { suggestions: [] };
    }

    const db = getDb();
    const suggestions: SearchSuggestion[] = fetchGeneSuggestions(
      db,
      searchText,
      pageLimit,
      query.direction ?? null,
    );
    return { suggestions, searchText: origText };
  },
);
