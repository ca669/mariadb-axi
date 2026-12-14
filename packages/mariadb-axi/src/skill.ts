import { createSkillMarkdown } from "../../core/src/skill.js";
import { DESCRIPTION } from "./cli.js";

export const skillMarkdown = (): string =>
  createSkillMarkdown({
    name: "mariadb-axi",
    trigger:
      "Read-only MariaDB access through the mariadb-axi CLI - list databases and tables, describe columns, indexes and foreign keys, sample rows, run capped SELECT/SHOW/EXPLAIN queries. " +
      "Use whenever a task needs to look at data or schema in a MariaDB database. It cannot change data.",
    description: DESCRIPTION,
  });
