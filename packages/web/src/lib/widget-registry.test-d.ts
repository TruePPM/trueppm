/**
 * Compile-time contract tests for per-slot registration typing (#4483).
 *
 * This file has no runtime: `tsc --noEmit` (the `typecheck` script and the
 * `web:build` type-check) is the test. Each `@ts-expect-error` asserts that a
 * registration the contract forbids fails to compile; if the typing regresses
 * to the old untyped `register(slot, SlotRegistration)` the directive itself
 * becomes an "unused @ts-expect-error" error and the build goes red.
 */
import type { ComponentType } from 'react';
import { WidgetRegistry, type DrawerSectionProps } from './widget-registry';

const registry = new WidgetRegistry();

const NoProps: ComponentType = () => null;
const NeedsFoo: ComponentType<{ foo: string }> = () => null;
const DrawerSection: ComponentType<DrawerSectionProps> = () => null;
const RenamedDrawerProp: ComponentType<{ taskIdentifier: string; projectId: string }> = () => null;

// --- accepted -------------------------------------------------------------
registry.register('project_settings.integrations', { id: 'a', component: NoProps, priority: 1 });
registry.register('task_detail.section', {
  id: 'b',
  component: DrawerSection,
  priority: 1,
  title: 'B',
  canRender: (ctx) => ctx.task !== undefined,
});

// --- a component that needs props the OSS host does not pass ---------------
registry.register('user_settings.connected_accounts', {
  id: 'c',
  // @ts-expect-error user_settings.connected_accounts renders its cards with no props
  component: NeedsFoo,
  priority: 1,
});

// --- a renamed drawer prop (taskId -> taskIdentifier) ----------------------
registry.register('task_detail.section', {
  id: 'd',
  // @ts-expect-error task_detail.section passes `taskId`, not `taskIdentifier`
  component: RenamedDrawerProp,
  priority: 1,
  title: 'D',
});

// --- slot-specific options belong to their own slot only -------------------
registry.register('project_settings.integrations', {
  id: 'e',
  component: NoProps,
  priority: 1,
  // @ts-expect-error `title` is a task_detail.section option
  title: 'E',
});

// --- canRender context is per slot -----------------------------------------
registry.register('nav.portfolio_section', {
  id: 'f',
  component: NoProps,
  priority: 1,
  // @ts-expect-error `task` exists only on the task_detail.section context
  canRender: (ctx: { task: unknown }) => ctx.task !== undefined,
});

// --- task_detail.section requires `title` ----------------------------------
// @ts-expect-error `title` is required for task_detail.section
registry.register('task_detail.section', { id: 'g', component: DrawerSection, priority: 1 });

// --- get() returns the slot's own registration type -------------------------
const sections = registry.get('task_detail.section');
void sections[0]?.title.length;
