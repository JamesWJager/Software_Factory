# Share a deterministic runtime between the CLI and GitHub Actions

One TypeScript runtime plans transitions from state, events, and policy so local simulation and hosted runs follow the same rules. Consumers pin thin workflow entry points to a factory commit and obtain its compatible runtime explicitly. This keeps implementation updates centralized while requiring each release to declare which components work together.
