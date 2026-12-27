import pack from "./topics.json" with { type: "json" };

export const POOL_FIELDS = pack.topics.flatMap(({ group, slug, name, tags }) =>
  group === "field" && tags?.length ? [{ slug, name, tags }] : []);
