import 'reflect-metadata';
import { randomUUID } from 'node:crypto';

import { Inject, type INestApplication, Module } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants.js';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ResourcesController } from './resources.controller.js';
import { ResourcesService } from './resources.service.js';

// Who may do this is tested elsewhere: this is about what a form may have in it.
Reflect.deleteMetadata(GUARDS_METADATA, ResourcesController);
// The build says this by the type, and the tests' compiler does not.
Inject(ResourcesService)(ResourcesController, undefined, 0);

const createFile = vi.fn(async (..._: unknown[]) => ({ id: 'resource' }));
@Module({
  controllers: [ResourcesController],
  providers: [{ provide: ResourcesService, useValue: { createFile } }],
})
class UploadTestModule {}

describe('the form that uploads a resource', () => {
  let app: INestApplication;
  let url: string;
  beforeAll(async () => {
    app = await NestFactory.create(UploadTestModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    url = `${await app.getUrl()}/api/v1/workspaces/${randomUUID()}/resources/file`;
  });
  afterAll(async () => {
    await app?.close();
  });

  it('may have a file and every field there is, and no more', async () => {
    const send = (form: FormData) => fetch(url, { method: 'POST', body: form });
    const form = new FormData();
    const fields = {
      ...{ title: 'Paper', description: 'Handed out' },
      ...{ sessionId: randomUUID(), agendaItemId: randomUUID() },
    };
    for (const [name, value] of Object.entries(fields)) form.set(name, value);
    form.set('file', new Blob([new Uint8Array(1000)]), 'paper.pdf');
    expect((await send(form)).status).toBe(201);
    expect(createFile.mock.lastCall?.[1]).toEqual(fields);
    form.set('another', 'one');
    expect((await send(form)).status).toBe(400);
    expect(createFile).toHaveBeenCalledTimes(1);
  });
});
