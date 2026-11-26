// Single source of truth for the asset module's shared lists.
// The register (AssetManagementModule), the add/edit form (AssetForm) and the
// detail view (AssetDetail) all read from here, so adding a category or changing
// a status colour is done in ONE place and the three screens can never drift.

// The kinds of asset a hospital tracks. Add one here and it appears in both the
// add/edit form's dropdown and the register's category filter automatically.
export const ASSET_CATEGORIES = ['Medical Equipment', 'Furniture', 'IT Equipment', 'Vehicle', 'Other']

// Badge colours per asset status, shared by the register table and the detail
// header so one status never shows two different colours on two screens.
export const STATUS_BADGE = {
  ACTIVE: 'bg-green-50 text-green-700 border-green-200',
  UNDER_REPAIR: 'bg-orange-50 text-orange-700 border-orange-200',
  RETIRED: 'bg-blue-50 text-blue-700 border-blue-200',
  DISPOSED: 'bg-gray-100 text-gray-500 border-gray-200',
}
