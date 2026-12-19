// Optional entry point. The core WebCodecs bindings do not load the agent SDK.
export * from './agent-media';
export { Agent, createAgent } from './agent/agent';
export type { AgentOptions, StreamItem, StreamOptions, StreamResult } from './agent/agent';
export type { Box, Capture, FrameInfo, FrameInput, Observation, ScreenInput, Size, Target, TargetState } from './agent/frame';
export type { ClickCheck, ClickRequest, Decision, DecisionReason, Verdict } from './agent/verify';
export type { Action, ActionInput, ActionMetadata, Outcome, Replay } from './agent/trace';
export type { Regression } from './agent/regression';
