import { withApiHandler } from "@/lib/api-handler";
import { getDbState } from "@/lib/db";
import { sendMarkdown } from "@/lib/markdown/format";
import { renderRegionsMarkdown } from "@/lib/markdown/regions";

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "none",
    errorLabel: "text/regions",
  },
  ({ res }) => {
    const state = getDbState();
    sendMarkdown(res, renderRegionsMarkdown(state));
    return res;
  },
);
