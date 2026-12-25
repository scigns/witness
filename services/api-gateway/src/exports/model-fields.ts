import { Prisma } from '@prisma/client';

export interface Field {
  readonly name: string;
  /** `object` is a relation. */
  readonly kind: string;
  readonly type: string;
  readonly isList: boolean;
  /** The columns here that hold the other side's id. */
  readonly relationFromFields?: readonly string[];
}

const MODELS = new Map(Prisma.dmmf.datamodel.models.map((model) => [model.name, model.fields]));

/** A model's columns and relations, as the schema declares them. */
export function fieldsOf(model: string): readonly Field[] {
  const fields = MODELS.get(model);
  if (fields === undefined) throw new Error(`No model '${model}'.`);
  return fields;
}
