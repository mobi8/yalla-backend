export const costumeSlotPrefixes = { EYEWEAR: 'camel_glasses_', OUTFIT: 'camel_outfit_', HEAD: 'camel_hat_',
  NECK: 'camel_neck_', SHOES: 'camel_shoes_', BACK: 'camel_back_' } as const;

export const legacyOutfitIds: ReadonlySet<string> = new Set([
  'camel_back_beach_club', 'camel_back_desert_explorer', 'camel_back_gentleman',
  'camel_back_master_chef', 'camel_back_rock_star', 'camel_back_street_boss',
]);

export const addedCostumeIds = [
  'camel_glasses_classicshades',
  'camel_glasses_cybercamel',
  'camel_glasses_desertgoggles',
  'camel_glasses_discoshades',
  'camel_glasses_flameshades',
  'camel_glasses_goldenaviators',
  'camel_glasses_goldendisco',
  'camel_glasses_goldenrounds',
  'camel_glasses_loveshades',
  'camel_glasses_neonvisor',
  'camel_glasses_oceanracer',
  'camel_glasses_palmshades',
  'camel_glasses_pixelshades',
  'camel_glasses_rainbowvisor',
  'camel_glasses_retroshades',
  'camel_glasses_royalshades',
  'camel_glasses_rubyshades',
  'camel_glasses_snowgoggles',
  'camel_glasses_starshades',
  'camel_glasses_steampunkgoggles',
  'camel_hat_chefhat',
  'camel_hat_desertexplorer',
  'camel_hat_flowercrown',
  'camel_hat_goldenlaurel',
  'camel_hat_jewelcrown',
  'camel_hat_luckytophat',
  'camel_hat_magichat',
  'camel_hat_reindeerhat',
  'camel_hat_royalcrown',
  'camel_hat_royalturban',
  'camel_hat_safarihat',
  'camel_hat_sheriffhat',
  'camel_hat_skypilot',
  'camel_hat_starparty',
  'camel_hat_winteraviator',
  'camel_hat_wintercap',
  'camel_neck_amethystcharm',
  'camel_neck_bohofeather',
  'camel_neck_crescentmoon',
  'camel_neck_crimsonscarf',
  'camel_neck_desertgold',
  'camel_neck_emeraldroyale',
  'camel_neck_explorercharm',
  'camel_neck_festivalbells',
  'camel_neck_fortunecoins',
  'camel_neck_goldenstar',
  'camel_neck_goldensun',
  'camel_neck_icecrystal',
  'camel_neck_luckyclover',
  'camel_neck_oasiscoins',
  'camel_neck_pearlstrand',
  'camel_neck_purplemajesty',
  'camel_neck_royalsapphire',
  'camel_neck_rubyblossom',
  'camel_neck_sapphirescarf',
  'camel_neck_turquoisebeads',
] as const;

export const costumeIds = [
  'camel_hat_star_cap',
  'camel_hat_turkey',
  'camel_hat_viking',
  'camel_hat_yellow_snow',
  'camel_glasses_aqua',
  'camel_glasses_fire',
  'camel_glasses_gold',
  'camel_glasses_pineapple',
  'camel_glasses_ray_ban',
  'camel_glasses_star',
  'camel_neck_bell',
  'camel_neck_egypt',
  'camel_neck_star',
  'camel_back_blue_crown',
  'camel_back_ivory_angel',
  'camel_back_purple_evil',
  ...addedCostumeIds,
] as const;


// These IDs remain readable in historic inventory, receipts and backups. Never reissue them.
export const retiredCostumeIds: ReadonlySet<string> = new Set([
  'camel_shoes_blue_snow', 'camel_shoes_red_snow',
  'camel_tail_fire', 'camel_tail_purple_fire', 'camel_tail_universe',
]);

export function costumeDisplayOrder(id: string) {
  const index = (costumeIds as readonly string[]).indexOf(id);
  // Reserve the historical ordering positions for retired shoes and tails.
  return index < 0 ? 1000 : index + (index >= 16 ? 7 : 2);
}
