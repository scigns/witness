-- How a person is represented in one workspace. Additive: a new table only.

CREATE TABLE "workspace_profile" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "display_name" VARCHAR(200),
    "title" VARCHAR(200),
    "department" VARCHAR(200),
    "affiliation" VARCHAR(300),
    "responsibility" VARCHAR(1000),
    "qualifications" VARCHAR(1000),
    "contact" VARCHAR(320),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "workspace_profile_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "workspace_profile_workspace_id_user_id_key" ON "workspace_profile"("workspace_id", "user_id");
CREATE INDEX "workspace_profile_user_id_idx" ON "workspace_profile"("user_id");

ALTER TABLE "workspace_profile" ADD CONSTRAINT "workspace_profile_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "workspace_profile" ADD CONSTRAINT "workspace_profile_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "witness_user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
