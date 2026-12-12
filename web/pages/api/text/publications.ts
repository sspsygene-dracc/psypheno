import { withApiHandler } from "@/lib/api-handler";
import { getDb } from "@/lib/db";
import { sendMarkdown } from "@/lib/markdown/format";
import { renderPublicationsMarkdown } from "@/lib/markdown/publications";

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "none",
    errorLabel: "text/publications",
  },
  ({ res }) => {
    const db = getDb();
    sendMarkdown(res, renderPublicationsMarkdown(db));
    return res;
  },
);
