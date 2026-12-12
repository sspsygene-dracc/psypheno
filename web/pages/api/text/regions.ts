import { withApiHandler } from "@/lib/api-handler";
import { getDb } from "@/lib/db";
import { sendMarkdown } from "@/lib/markdown/format";
import { renderRegionsMarkdown } from "@/lib/markdown/regions";

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "none",
    errorLabel: "text/regions",
  },
  ({ res }) => {
    const db = getDb();
    sendMarkdown(res, renderRegionsMarkdown(db));
    return res;
  },
);
