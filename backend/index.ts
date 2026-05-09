import express from "express";
import { tavily } from "@tavily/core";
import OpenAI from "openai";
import { z } from "zod";
import { PROMPT_TEMPLATE, SYSTEM_PROMPT } from "./prompt";
import { prisma } from "./prisma/db";
const FOLLOWUPS_SYSTEM_PROMPT = `You are a helpful assistant. Given a user query and web search context, return exactly 3 relevant follow-up questions the user might want to ask next. Respond with only valid JSON in this exact format: {"followups": ["question 1", "question 2", "question 3"]}`;

const MAIN_MODEL = "gpt-4o";
const FOLLOWUPS_MODEL = "gpt-4o-mini";

const app = express();
app.use(express.json());

const tvly = tavily({ apiKey: process.env.TAVILY_API_KEY });
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
  maxRetries: 0,
});

const FollowupsSchema = z.object({
  followups: z
    .array(z.string().min(1))
    .length(3, "LLM must return exactly 3 follow-up questions"),
});

type SSEEvent = "sources" | "answer" | "followups" | "done" | "error";
app.post("/perplexify-ask", async (req, res) => {
  const query: unknown = req.body?.query;
  if (typeof query !== "string" || query.trim().length === 0) {
    return res.status(400).json({ error: "`query` is required" });
  }

  // TODO: verify user credits
  // TODO: check semantic cache for a similar query

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  const send = (event: SSEEvent, data: unknown) => {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  const heartbeat = setInterval(() => res.write(": ping\n\n"), 15_000);

  let aborted = false;
  res.once("close", () => {
    aborted = true;
  });

  try {
    const webSearchResponse = await tvly.search(query, {
      searchDepth: "basic",
    });
    const sources = (webSearchResponse.results ?? []).slice(0, 3).map((r) => ({
      title: r.title,
      url: r.url,
      snippet: r.content?.slice(0, 500) ?? "",
    }));

    send("sources", sources);

    const prompt = PROMPT_TEMPLATE.replace(
      "{{WEB_SEARCH_RESULTS}}",
      JSON.stringify(sources),
    ).replace("{{USER_QUERY}}", query);

    const followupsPromise = openai.chat.completions
      .create({
        model: FOLLOWUPS_MODEL,
        messages: [
          { role: "system", content: FOLLOWUPS_SYSTEM_PROMPT },
          { role: "user", content: prompt },
        ],
      })
      .then((r) =>
        FollowupsSchema.parse(JSON.parse(r.choices[0]?.message.content ?? "")),
      )
      .catch((err) => {
        console.error("Follow-ups failed:", err);
        return null;
      });

    const stream = await openai.chat.completions.create({
      model: MAIN_MODEL,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: prompt },
      ],
      stream: true,
    });

    for await (const chunk of stream) {
      if (aborted) break;
      const delta = chunk.choices[0]?.delta?.content;
      if (delta) send("answer", { delta });
    }

    if (aborted) return;

    const followups = await followupsPromise;
    if (followups) send("followups", followups.followups);

    send("done", { ok: true });
    res.end();

    // TODO: persist { query, sources, followups } for cache + history
  } catch (err) {
    console.error(err);
    if (!res.headersSent) {
      return res
        .status(500)
        .json({ error: "Failed to generate response. Please try again." });
    }
    send("error", {
      message: err instanceof Error ? err.message : "Unknown error",
    });
    res.end();
  } finally {
    clearInterval(heartbeat);
  }
});

export { app };

if (import.meta.main) {
  app.listen(3000, () => {
    console.log("Server is running on port 3000");
  });
}
