/**
 * Stand-in services for tests and development screens. Never import this
 * from code that ships to a site: production code talks to the real resolvers.
 */
export { createFakeBackend, type FakeBackend, type FakeControl, type FakeOptions, type FakeRole } from './backend';
export { SAMPLE, buildSampleDesk, type FakeDeskData, type FakeRequest, type FakeStep } from './sample-desk';
export { toyScheduler } from './toy-scheduler';
