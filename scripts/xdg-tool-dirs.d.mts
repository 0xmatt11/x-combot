export function updaterToolDirs(): {
  data: string;
  state: string;
  cache: string;
  config: string;
};

export function withUpdaterToolDirs(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
