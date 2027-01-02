"""URL routing for the resources app."""

from __future__ import annotations

from django.urls import path
from rest_framework.routers import DefaultRouter

from trueppm_api.apps.resources.allocation_views import (
    AllocationCheckView,
    AllocationView,
    AssignmentCheckView,
    RosterLoadView,
)
from trueppm_api.apps.resources.bulk_units import BulkAssignmentUnitsView
from trueppm_api.apps.resources.views import (
    ProjectResourceViewSet,
    ResourceSkillViewSet,
    ResourceViewSet,
    SkillViewSet,
    TaskResourceViewSet,
    TaskSkillRequirementViewSet,
)

router = DefaultRouter()
router.register(r"resources", ResourceViewSet, basename="resource")
router.register(r"task-resources", TaskResourceViewSet, basename="task-resource")
router.register(r"skills", SkillViewSet, basename="skill")
router.register(r"resource-skills", ResourceSkillViewSet, basename="resource-skill")
router.register(r"project-resources", ProjectResourceViewSet, basename="project-resource")
router.register(
    r"task-skill-requirements",
    TaskSkillRequirementViewSet,
    basename="task-skill-requirement",
)

urlpatterns = [
    path("allocations/", AllocationView.as_view(), name="allocations"),
    path(
        "projects/<uuid:pk>/allocation-check/",
        AllocationCheckView.as_view(),
        name="project-allocation-check",
    ),
    path(
        "projects/<uuid:pk>/assignment-check/",
        AssignmentCheckView.as_view(),
        name="project-assignment-check",
    ),
    path(
        "projects/<uuid:pk>/roster-load/",
        RosterLoadView.as_view(),
        name="project-roster-load",
    ),
    path(
        "resources/<uuid:pk>/assignments/units/",
        BulkAssignmentUnitsView.as_view(),
        name="resource-assignment-units",
    ),
    *router.urls,
]
