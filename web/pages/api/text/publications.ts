import { withApiHandler } from "@/lib/api-handler";
import { getDbState } from "@/lib/db";
import { sendMarkdown } from "@/lib/markdown/format";
import { renderPublicationsMarkdown } from "@/lib/markdown/publications";

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "none",
    errorLabel: "text/publications",
  },
  ({ res }) => {
    const state = getDbState();
    sendMarkdown(res, renderPublicationsMarkdown(state));
    return res;
  },
);
