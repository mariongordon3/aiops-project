// AgentCore Runtime entry point. The runtime POSTs an alarm summary to /invocations and expects
// the investigation result back. Config comes from environment variables set by Terraform.
import { BedrockAgentCoreApp } from "bedrock-agentcore/runtime";
import { z } from "zod";
import { investigate } from "./agent.js";

const need = (n: string) => {
  const v = process.env[n];
  if (!v) throw new Error(`Missing env var ${n}`);
  return v;
};

const AlarmSchema = z.object({
  alarmName: z.string(),
  state: z.string(),
  previousState: z.string().optional(),
  reason: z.string().optional(),
  description: z.string().optional(),
  time: z.string(),
});

const app = new BedrockAgentCoreApp({
  invocationHandler: {
    requestSchema: AlarmSchema,
    process: async (alarm) => {
      const result = await investigate(
        alarm,
        {
          region: process.env.AWS_REGION ?? "us-east-1",
          knowledgeBaseId: need("KB_ID"),
          dbInstanceId: need("DB_ID"),
          loadBalancerDimension: need("LB_DIM"),
          ecsCluster: need("ECS_CLUSTER"),
          ecsService: need("ECS_SERVICE"),
        },
        { modelId: process.env.MODEL_ID ?? "global.anthropic.claude-sonnet-4-6" },
      );
      return result;
    },
  },
});

app.run();
