/**
 * An industry pack is data, not code. The platform loads the pack a company picked at
 * signup and uses it for vocabulary, fields, pipelines, templates, automations and AI rules.
 */
export type FieldType =
  | "text"
  | "longtext"
  | "number"
  | "money"
  | "date"
  | "select"
  | "multiselect"
  | "phone"
  | "email"
  | "address"
  | "boolean";

export interface FieldDef {
  key: string;
  label: { en: string; es: string };
  type: FieldType;
  options?: string[];
  required?: boolean;
  /** The AI may ask for this field in chat during intake. */
  aiCollectable?: boolean;
}

export interface ContactTypeDef {
  key: string;
  label: { en: string; es: string };
  fields: FieldDef[];
}

export interface RecordTypeDef {
  key: string;
  label: { en: string; es: string };
  labelPlural: { en: string; es: string };
  statuses: string[];
  fields: FieldDef[];
}

export interface StageDef {
  key: string;
  name: string;
  won?: boolean;
  lost?: boolean;
  /** Sent to the client when a deal enters this stage, if stage updates are on. */
  clientMessage?: { en: string; es: string };
}

export interface PipelineDef {
  key: string;
  name: string;
  /** Contact types this pipeline is used for. */
  contactTypes: string[];
  stages: StageDef[];
}

/**
 * Where each {{n}} placeholder of a template gets its value when an automation sends it.
 * "manual" means a person fills it in, so automations create a task instead of sending.
 */
export type TemplateParamSource =
  | "contact.first_name"
  | "company.name"
  | "company.review_link"
  | "company.booking_link"
  | "deal.title"
  | "user.first_name"
  | "manual";

export interface TemplateDef {
  key: string;
  params: TemplateParamSource[];
  category: "marketing" | "utility" | "authentication";
  body: { en: string; es: string };
}

export interface AutomationRecipe {
  key: string;
  name: string;
  description: string;
  trigger:
    | { type: "new_contact" }
    | { type: "stage_entered"; pipeline: string; stage: string }
    | { type: "no_reply"; hours: number }
    | { type: "date_field"; field: string; daysBefore: number[] }
    | { type: "keyword"; words: string[] }
    | { type: "record_changed"; recordType: string; field: string };
  actions: Array<
    | { type: "send_template"; template: string }
    | { type: "ai_reply"; goal: string }
    | { type: "assign"; to: "round_robin" | "owner" }
    | { type: "create_task"; title: string }
    | { type: "notify_team"; message: string }
    | { type: "move_stage"; pipeline: string; stage: string }
  >;
  enabledByDefault: boolean;
}

export interface IndustryPack {
  id: "realtor" | "contractor" | "accounting";
  version: number;
  name: string;
  subtypes: Array<{ key: string; name: string }>;
  vocabulary: {
    contact: string;
    contacts: string;
    deal: string;
    deals: string;
  };
  /** Departments created at signup; the first is the default for unrouted chats. */
  departments: Array<{ name: string; keywords: string[]; color: string }>;
  contactTypes: ContactTypeDef[];
  recordTypes: RecordTypeDef[];
  pipelines: PipelineDef[];
  templates: TemplateDef[];
  automations: AutomationRecipe[];
  ai: {
    tone: string;
    neverDo: string[];
    intakeGoal: string;
  };
  dashboard: string[];
  integrations: string[];
}
