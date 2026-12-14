// Apply the small local-only integration to a clean checkout of WeKnora v0.9.0.
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('Usage: node prepare-source.mjs <weknora-source>');
const ownDirectory = dirname(fileURLToPath(import.meta.url));

function replaceExactly(file, before, after) {
  const path = join(source, file);
  const content = readFileSync(path, 'utf8');
  if (content.split(before).length !== 2) throw new Error('Upstream source did not match: ' + file);
  writeFileSync(path, content.replace(before, after));
}

copyFileSync(join(ownDirectory, 'bootstrap.go'), join(source, 'cmd/server/duli_bootstrap.go'));
replaceExactly('cmd/server/main.go', '\trunStartupBootstrap(c)',
  '\tif err := duliLocalBootstrap(c); err != nil {\n\t\tfmt.Fprintln(os.Stderr, "DULI_PRIVATE_BOOTSTRAP_FAILED:", err)\n\t\tos.Exit(1)\n\t}');
replaceExactly('cmd/server/main.go', '\t\taddr := fmt.Sprintf("%s:%d", cfg.Server.Host, cfg.Server.Port)',
  '\t\tcfg.Server.Host = "127.0.0.1"\n\t\tcfg.Server.Port = duliRequestedPort\n\t\taddr := fmt.Sprintf("%s:%d", cfg.Server.Host, cfg.Server.Port)');
replaceExactly('cmd/server/main.go', '\t\tctx, done := context.WithCancel(context.Background())',
  '\t\tfmt.Printf("DULI_PRIVATE_READY:%d\\n", cfg.Server.Port)\n\t\tctx, done := context.WithCancel(context.Background())');
replaceExactly('cmd/server/main.go', '\t\t\tsig := <-signals\n\t\t\tlogger.Infof(context.Background(), "Received signal: %v, starting server shutdown...", sig)',
  '\t\t\tselect {\n\t\t\tcase sig := <-signals:\n\t\t\t\tlogger.Infof(context.Background(), "Received signal: %v, starting server shutdown...", sig)\n\t\t\tcase <-duliParentClosed:\n\t\t\t\tlogger.Info(context.Background(), "DULI parent closed, starting server shutdown...")\n\t\t\t}');
replaceExactly('internal/handler/auth.go', '\t"net/http"', '\t"net/http"\n\t"os"');
replaceExactly('internal/handler/auth.go', 'func (h *AuthHandler) resolveRegistrationMode(ctx context.Context) string {',
  'func (h *AuthHandler) resolveRegistrationMode(ctx context.Context) string {\n\tif os.Getenv("DULI_PRIVATE_RUNTIME") == "1" { return config.AuthRegistrationModeInviteOnly }');
replaceExactly('internal/application/repository/model.go', 'return r.db.WithContext(ctx).Debug().Model(&types.Model{}).Where(',
  'return r.db.WithContext(ctx).Model(&types.Model{}).Where(');
replaceExactly('internal/application/repository/user.go', '\t"context"', '\t"context"\n\t"crypto/sha256"\n\t"encoding/hex"');
replaceExactly('internal/application/repository/user.go',
  'func (r *authTokenRepository) CreateToken(ctx context.Context, token *types.AuthToken) error {\n\treturn r.db.WithContext(ctx).Create(token).Error\n}',
  'func duliTokenHash(value string) string { sum := sha256.Sum256([]byte(value)); return hex.EncodeToString(sum[:]) }\n\nfunc (r *authTokenRepository) CreateToken(ctx context.Context, token *types.AuthToken) error {\n\tstored := *token\n\tstored.Token = duliTokenHash(token.Token)\n\treturn r.db.WithContext(ctx).Create(&stored).Error\n}');
replaceExactly('internal/application/repository/user.go', 'Where("token = ?", tokenValue).First(&token).Error',
  'Where("token = ?", duliTokenHash(tokenValue)).First(&token).Error');
replaceExactly('internal/application/service/user.go', '\t\t"type":      "access",',
  '\t\t"type":      "access",\n\t\t"jti":       uuid.New().String(),');
replaceExactly('internal/application/service/user.go', '\t\t"type":    "refresh",',
  '\t\t"type":    "refresh",\n\t\t"jti":     uuid.New().String(),');
replaceExactly('internal/utils/security.go', 'if IsSystemProxy(addr) || IsSSRFWhitelisted(host) {',
  'if IsSystemProxy(addr) || IsSSRFWhitelisted(host) || (os.Getenv("DULI_PRIVATE_RUNTIME") == "1" && addr != "" && addr == os.Getenv("DULI_MODEL_BRIDGE_ADDRESS")) {');
replaceExactly('internal/utils/security.go', '\t// If the host is whitelisted, skip the heavy checks.',
  '\tif os.Getenv("DULI_PRIVATE_RUNTIME") == "1" && scheme == "http" && parsed.User == nil && parsed.Host != "" && parsed.Host == os.Getenv("DULI_MODEL_BRIDGE_ADDRESS") { return nil }\n\n\t// If the host is whitelisted, skip the heavy checks.');
replaceExactly('internal/infrastructure/docparser/engine_registry.go', '\t"fmt"', '\t"fmt"\n\t"os"');
replaceExactly('internal/infrastructure/docparser/engine_registry.go', ') (interfaces.DocReader, error) {\n\tif registration, ok := lookupEngine(engine); ok {',
  ') (interfaces.DocReader, error) {\n\tif os.Getenv("DULI_PRIVATE_RUNTIME") == "1" {\n\t\tif !isURL && IsSimpleFormat(fileType) && (engine == "" || engine == SimpleEngineName) { return &SimpleFormatReader{}, nil }\n\t\treturn nil, fmt.Errorf("private local runtime cannot send documents to external parsers")\n\t}\n\tif registration, ok := lookupEngine(engine); ok {');
replaceExactly('internal/application/service/session_qa_helpers.go', '\t"fmt"', '\t"fmt"\n\t"os"');
replaceExactly('internal/application/service/session_qa_helpers.go',
  'if configuredAgentModelID == "" && !types.UsesWorkspaceModelFallback(customAgent) {',
  'if configuredAgentModelID == "" && !types.UsesWorkspaceModelFallback(customAgent) &&\n\t\t\t!(os.Getenv("DULI_PRIVATE_RUNTIME") == "1" && customAgent.IsBuiltin && customAgent.ID == types.BuiltinSmartReasoningID) {');
replaceExactly('internal/application/service/session_qa_helpers.go',
  '\treturn s.selectChatModelID(ctx, knowledgeBaseIDs, knowledgeIDs)',
  '\tif os.Getenv("DULI_PRIVATE_RUNTIME") == "1" && customAgent != nil && customAgent.IsBuiltin &&\n\t\tcustomAgent.ID == types.BuiltinSmartReasoningID && configuredAgentModelID == "" {\n\t\tmodels, err := s.modelService.ListModels(ctx)\n\t\tif err != nil { return "", 0, fmt.Errorf("failed to list workspace models: %w", err) }\n\t\tfor _, model := range models {\n\t\t\tif model != nil && model.Type == types.ModelTypeKnowledgeQA && model.Status == types.ModelStatusActive && slices.Contains(model.DefaultFor, string(types.ModelTypeKnowledgeQA)) { return model.ID, tenantID, nil }\n\t\t}\n\t\treturn "", 0, fmt.Errorf("chat model is not configured: set a workspace default for agent %s", customAgent.ID)\n\t}\n\treturn s.selectChatModelID(ctx, knowledgeBaseIDs, knowledgeIDs)');
replaceExactly('internal/application/service/session_agent_qa.go', '\t"fmt"', '\t"fmt"\n\t"os"');
replaceExactly('internal/application/service/session_agent_qa.go',
  'if rerankModelID == "" && types.UsesWorkspaceModelFallback(req.CustomAgent) {',
  'if rerankModelID == "" && os.Getenv("DULI_PRIVATE_RUNTIME") == "1" {\n\t\t\tlogger.Info(ctx, "No rerank model configured; private Lite searches in retrieval order")\n\t\t} else if rerankModelID == "" && types.UsesWorkspaceModelFallback(req.CustomAgent) {');
