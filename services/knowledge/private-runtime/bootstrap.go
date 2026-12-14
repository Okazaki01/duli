// Copied into WeKnora's cmd/server when building the local-only DULI runtime.
package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"strings"

	apprepo "github.com/Tencent/WeKnora/internal/application/repository"
	"github.com/Tencent/WeKnora/internal/database"
	"github.com/Tencent/WeKnora/internal/types"
	"github.com/Tencent/WeKnora/internal/types/interfaces"
	"go.uber.org/dig"
)

type duliBootstrapRequest struct {
	UserID      string           `json:"userId"`
	Role        string           `json:"role"`
	Port        int              `json:"port"`
	DisplayName string           `json:"displayName,omitempty"`
	ModelBridge *duliModelBridge `json:"modelBridge,omitempty"`
}

type duliModelBridge struct {
	BaseURL        string `json:"baseUrl"`
	APIKey         string `json:"apiKey"`
	ChatModel      string `json:"chatModel"`
	EmbeddingModel string `json:"embeddingModel"`
}

var duliRequestedPort int
var duliParentClosed = make(chan struct{})

const (
	duliEmbeddingModelID = "d0110001-0000-4000-8000-000000000001"
	duliChatModelID = "d0110001-0000-4000-8000-000000000002"
	duliModelOwner = "duli-private-bridge"
)

func duliConfigureModels(ctx context.Context, tenantID uint64, bridge *duliModelBridge,
	models interfaces.ModelService, repo interfaces.ModelRepository, tenants interfaces.TenantService) error {
	ctx = context.WithValue(ctx, types.TenantIDContextKey, tenantID)
	var baseURL, apiKey, chatName, embeddingName string
	if bridge != nil {
		parsed, err := url.Parse(bridge.BaseURL)
		if err != nil || parsed.Scheme != "http" || parsed.Host != os.Getenv("DULI_MODEL_BRIDGE_ADDRESS") ||
			parsed.Hostname() != "127.0.0.1" || parsed.Port() == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" ||
			bridge.APIKey == "" || len(bridge.APIKey) > 4096 || strings.ContainsAny(bridge.APIKey, "\r\n") {
			return errors.New("invalid local model bridge")
		}
		for _, name := range []string{bridge.ChatModel, bridge.EmbeddingModel} {
			if len(name) > 200 || strings.TrimSpace(name) != name || strings.ContainsAny(name, "\r\n") {
				return errors.New("invalid local model name")
			}
		}
		baseURL, apiKey = bridge.BaseURL, bridge.APIKey
		chatName, embeddingName = bridge.ChatModel, bridge.EmbeddingModel
	}
	setModel := func(id, name string, kind types.ModelType) error {
		model, err := repo.GetByID(ctx, tenantID, id)
		if err != nil { return err }
		if model != nil && (model.IsBuiltin || model.TenantID != tenantID || model.ManagedBy != duliModelOwner || model.Type != kind) {
			return errors.New("local model ID belongs to another configuration")
		}
		if name == "" {
			if model != nil {
				model.Status = types.ModelStatusDownloadFailed
				model.Parameters.BaseURL, model.Parameters.APIKey = "", ""
				return models.UpdateModel(ctx, model)
			}
			return nil
		}
		created := model == nil
		if created { model = &types.Model{ID: id, TenantID: tenantID, ManagedBy: duliModelOwner, Type: kind} }
		model.Name, model.DisplayName, model.Source = name, name, types.ModelSourceRemote
		model.Status = types.ModelStatusActive
		model.Parameters = types.ModelParameters{BaseURL: baseURL, APIKey: apiKey, Provider: "openai"}
		if kind == types.ModelTypeEmbedding { model.Parameters.EmbeddingParameters.Dimension = 1024 }
		if created { return models.CreateModel(ctx, model) }
		return models.UpdateModel(ctx, model)
	}
	if err := setModel(duliEmbeddingModelID, embeddingName, types.ModelTypeEmbedding); err != nil { return err }
	if err := setModel(duliChatModelID, chatName, types.ModelTypeKnowledgeQA); err != nil { return err }
	tenant, err := tenants.GetTenantByID(ctx, tenantID)
	if err != nil { return err }
	if tenant == nil { return errors.New("local workspace not found") }
	if tenant.DefaultSettings == nil { tenant.DefaultSettings = &types.DefaultSettings{} }
	if tenant.DefaultSettings.EmbeddingModelID == "" && embeddingName != "" { tenant.DefaultSettings.EmbeddingModelID = duliEmbeddingModelID }
	if tenant.DefaultSettings.EmbeddingModelID == duliEmbeddingModelID && embeddingName == "" { tenant.DefaultSettings.EmbeddingModelID = "" }
	if tenant.DefaultSettings.ChatModelID == "" && chatName != "" { tenant.DefaultSettings.ChatModelID = duliChatModelID }
	if tenant.DefaultSettings.ChatModelID == duliChatModelID && chatName == "" { tenant.DefaultSettings.ChatModelID = "" }
	_, err = tenants.UpdateTenant(ctx, tenant)
	return err
}

func duliRandomPassword() (string, error) {
	var value [12]byte
	if _, err := rand.Read(value[:]); err != nil {
		return "", err
	}
	return "Duli1!" + hex.EncodeToString(value[:]), nil
}

// The local process receives its identity over its inherited stdin, never over
// HTTP. Only the trusted DULI launcher should set DULI_PRIVATE_RUNTIME.
func duliLocalBootstrap(c *dig.Container) error {
	if os.Getenv("DULI_PRIVATE_RUNTIME") != "1" {
		return errors.New("local runtime must be started by the DULI launcher")
	}
	var request duliBootstrapRequest
	if err := json.NewDecoder(io.LimitReader(os.Stdin, 8192)).Decode(&request); err != nil {
		return errors.New("invalid local bootstrap request")
	}
	if request.UserID == "" || len(request.UserID) > 512 || strings.TrimSpace(request.UserID) != request.UserID || request.Port < 1024 || request.Port > 65535 ||
		len([]rune(request.DisplayName)) > 60 || strings.ContainsAny(request.DisplayName, "\r\n\x00") ||
		(request.Role != string(types.TenantRoleOwner) && request.Role != string(types.TenantRoleContributor)) {
		return errors.New("invalid local bootstrap identity")
	}
	duliRequestedPort = request.Port
	go func() {
		_, _ = io.Copy(io.Discard, os.Stdin)
		close(duliParentClosed)
	}()

	var accessToken, refreshToken, localUserID string
	err := c.Invoke(func(users interfaces.UserService, members interfaces.TenantMemberService,
		models interfaces.ModelService, modelRepo interfaces.ModelRepository, tenants interfaces.TenantService) error {
		ctx := context.Background()
		version, dirty, known := database.CachedMigrationVersion()
		if !known || dirty || version != 51 || database.CachedMigrationError() != "" {
			return errors.New("local SQLite migrations did not complete cleanly")
		}
		const serviceEmail = "local-service-owner@duli.invalid"
		owner, err := users.GetUserByEmail(ctx, serviceEmail)
		if errors.Is(err, apprepo.ErrUserNotFound) {
			password, err := duliRandomPassword()
			if err != nil { return err }
			owner, err = users.Register(ctx, &types.RegisterRequest{Username: "duli_local_service_owner", Email: serviceEmail, Password: password})
			if err != nil { return err }
		} else if err != nil { return err }
		if owner == nil || !owner.IsActive || owner.TenantID == 0 || owner.IsSystemAdmin || owner.CanAccessAllTenants {
			return errors.New("invalid local service owner")
		}
		ownerMembership, err := members.GetMembership(ctx, owner.ID, owner.TenantID)
		if err != nil { return err }
		if ownerMembership == nil || ownerMembership.Role != types.TenantRoleOwner {
			return errors.New("local service owner membership is unavailable")
		}

		digest := sha256.Sum256([]byte(request.UserID))
		identifier := hex.EncodeToString(digest[:])
		email := identifier + "@identity.duli.invalid"
		user, err := users.GetUserByEmail(ctx, email)
		if errors.Is(err, apprepo.ErrUserNotFound) {
			password, err := duliRandomPassword()
			if err != nil { return err }
			user, err = users.Register(ctx, &types.RegisterRequest{Username: "duli_" + identifier[:32], Email: email,
				Password: password, TenantProvisioning: types.TenantProvisioningTenantless})
			if err != nil { return err }
		} else if err != nil { return err }
		if user == nil || !user.IsActive || user.IsSystemAdmin || user.CanAccessAllTenants ||
			(user.TenantID != 0 && user.TenantID != owner.TenantID) {
			return errors.New("local identity is not eligible for this workspace")
		}
		membership, err := members.GetMembership(ctx, user.ID, owner.TenantID)
		if err != nil { return err }
		role := types.TenantRole(request.Role)
		if membership == nil {
			if _, err = members.AddMember(ctx, user.ID, owner.TenantID, role, nil); err != nil { return err }
		} else if membership.Role != role {
			if err = members.UpdateRole(ctx, user.ID, owner.TenantID, role); err != nil { return err }
		}
		user.TenantID = owner.TenantID
		if name := strings.TrimSpace(request.DisplayName); name != "" { user.Username = "独砺 " + name }
		user.Preferences.LastActiveTenantID = nil
		if err = users.UpdateUser(ctx, user); err != nil { return err }
		if err = duliConfigureModels(ctx, owner.TenantID, request.ModelBridge, models, modelRepo, tenants); err != nil { return err }
		password, err := duliRandomPassword()
		if err != nil { return err }
		if err = users.AdminResetPassword(ctx, user.ID, password); err != nil { return err }
		accessToken, refreshToken, err = users.GenerateTokens(ctx, user)
		if err != nil { return err }
		localUserID = user.ID
		return nil
	})
	if err != nil { return err }
	response, err := json.Marshal(map[string]string{"userId": localUserID, "accessToken": accessToken, "refreshToken": refreshToken})
	if err != nil { return err }
	_, err = fmt.Fprintf(os.Stdout, "DULI_PRIVATE_BOOTSTRAP:%s\n", response)
	return err
}
