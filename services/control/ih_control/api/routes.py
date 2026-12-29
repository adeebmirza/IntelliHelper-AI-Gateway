"""`/api/v1` routes."""

from fastapi import APIRouter

from ih_control.api.routers.admin_keys import router as admin_keys_router
from ih_control.api.routers.audit import router as audit_router
from ih_control.api.routers.auth import router as auth_router
from ih_control.api.routers.budgets import router as budgets_router
from ih_control.api.routers.credentials import router as credentials_router
from ih_control.api.routers.deployments import router as deployments_router
from ih_control.api.routers.invitations import router as invitations_router
from ih_control.api.routers.keys import router as keys_router
from ih_control.api.routers.limits import router as limits_router
from ih_control.api.routers.oidc import router as oidc_router
from ih_control.api.routers.orgs import router as orgs_router
from ih_control.api.routers.prices import router as prices_router
from ih_control.api.routers.projects import router as projects_router
from ih_control.api.routers.routing import router as routing_router
from ih_control.api.routers.teams import router as teams_router
from ih_control.api.routers.usage import router as usage_router

router = APIRouter(prefix="/api/v1")
router.include_router(auth_router)
router.include_router(oidc_router)
router.include_router(orgs_router)
router.include_router(teams_router)
router.include_router(invitations_router)
router.include_router(projects_router)
router.include_router(keys_router)
router.include_router(credentials_router)
router.include_router(deployments_router)
router.include_router(routing_router)
router.include_router(budgets_router)
router.include_router(limits_router)
router.include_router(prices_router)
router.include_router(admin_keys_router)
router.include_router(usage_router)
router.include_router(audit_router)
