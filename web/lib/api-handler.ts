import type { NextApiRequest, NextApiResponse } from "next";
import type { z } from "zod";
import { setReadCacheHeaders } from "@/lib/cache-headers";

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export interface ApiHandlerContext<TQuery, TBody> {
  req: NextApiRequest;
  res: NextApiResponse;
  query: TQuery;
  body: TBody;
}

export interface ApiHandlerOptions<TQuery = unknown, TBody = unknown> {
  methods: readonly string[];
  cache?: "read" | "none";
  querySchema?: z.ZodType<TQuery>;
  bodySchema?: z.ZodType<TBody>;
  enabled?: boolean | (() => boolean);
  errorLabel?: string;
  invalidQueryMessage?: string;
  invalidBodyMessage?: string;
}

export function withApiHandler<
  TQuery = unknown,
  TBody = unknown,
  TRes = unknown,
>(
  options: ApiHandlerOptions<TQuery, TBody>,
  fn: (
    ctx: ApiHandlerContext<TQuery, TBody>,
  ) => Promise<TRes | NextApiResponse> | TRes | NextApiResponse,
): (req: NextApiRequest, res: NextApiResponse) => Promise<void> {
  return async (req: NextApiRequest, res: NextApiResponse): Promise<void> => {
    if (options.enabled !== undefined) {
      const isEnabled =
        typeof options.enabled === "function"
          ? options.enabled()
          : options.enabled;
      if (!isEnabled) {
        res.status(404).json({ error: "Not found" });
        return;
      }
    }

    if (!req.method || !options.methods.includes(req.method)) {
      res.setHeader("Allow", options.methods.join(", "));
      res.status(405).json({ error: "Method not allowed" });
      return;
    }

    let query = req.query as unknown as TQuery;
    if (options.querySchema) {
      const parsed = options.querySchema.safeParse(req.query);
      if (!parsed.success) {
        res
          .status(400)
          .json({ error: options.invalidQueryMessage ?? "Invalid request query" });
        return;
      }
      query = parsed.data;
    }

    let body = req.body as unknown as TBody;
    if (options.bodySchema) {
      const parsed = options.bodySchema.safeParse(req.body);
      if (!parsed.success) {
        res
          .status(400)
          .json({ error: options.invalidBodyMessage ?? "Invalid request body" });
        return;
      }
      body = parsed.data;
    }

    try {
      const result = await fn({ req, res, query, body });
      if (result === res || result === undefined) {
        return;
      }
      if (options.cache === "read") {
        setReadCacheHeaders(res);
      }
      res.status(200).json(result);
    } catch (err) {
      if (err instanceof HttpError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      console.error(
        `${options.errorLabel ?? req.url ?? "API"} handler error`,
        err,
      );
      res.status(500).json({ error: "Internal server error" });
    }
  };
}
