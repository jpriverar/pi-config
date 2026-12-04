import type { LockOwner } from "../task-lifecycle/types.js";
import { validateWorkScope } from "../work-catalog/membership.js";
import type { CatalogIssue, WorkScope } from "../work-catalog/model.js";
import {
  getCatalogEntity,
  listCatalogEntities,
} from "../work-catalog/presentation.js";
import type {
  CatalogService,
  CatalogCommand,
} from "../work-catalog/service.js";

export interface CatalogOperations {
  service: CatalogService;
  issues(): Promise<CatalogIssue[]>;
  select(sessionId: string, scope: WorkScope): Promise<void>;
}

export async function executeCatalogOperation(
  params: Record<string, any>,
  deps: CatalogOperations,
  owner: LockOwner,
): Promise<unknown> {
  const catalog = await deps.service.read();
  const issues = await deps.issues();
  switch (params.action) {
    case "list_areas":
    case "list_projects":
      return listCatalogEntities(
        catalog,
        issues,
        params.action === "list_areas" ? "area" : "project",
        params,
      );
    case "get_area":
    case "get_project":
      return {
        revision: catalog.revision,
        entity: getCatalogEntity(
          catalog,
          issues,
          params.action === "get_area" ? "area" : "project",
          params.id,
        ),
      };
    case "select": {
      const scope = validateWorkScope(catalog, params.scope);
      await deps.select(owner.sessionId, scope);
      return { revision: catalog.revision, scope };
    }
    default: {
      if (
        ![
          "create_area",
          "create_project",
          "rename",
          "describe",
          "move_project",
          "set_publication",
          "archive",
          "restore",
        ].includes(params.action)
      )
        throw new Error("unknown work catalog action");
      if (
        !Number.isSafeInteger(params.expectedRevision) ||
        params.expectedRevision < 0
      )
        throw new Error(
          "A catalog revision is required before mutation; read the entity first",
        );
      const { action, expectedRevision, ...fields } = params;
      const command = { ...fields, kind: action } as CatalogCommand;
      const changed = await deps.service.apply(
        command,
        expectedRevision,
        owner,
      );
      try {
        const updated = await deps.service.read();
        const entity =
          command.kind === "create_area" || command.kind === "set_publication"
            ? "area"
            : command.kind === "create_project" ||
                command.kind === "move_project"
              ? "project"
              : command.entity;
        return {
          ...changed,
          appliedRevision: changed.revision,
          revision: updated.revision,
          warnings: changed.warnings.slice(0, 10),
          warningsTruncated: changed.warnings.length > 10,
          entity: getCatalogEntity(updated, issues, entity, changed.entityId),
        };
      } catch (error) {
        return {
          ...changed,
          appliedRevision: changed.revision,
          warnings: [
            "Catalog change succeeded; presentation refresh failed: " +
              String(error).slice(0, 1000),
            ...changed.warnings.slice(0, 9),
          ],
          warningsTruncated: changed.warnings.length > 9,
        };
      }
    }
  }
}
