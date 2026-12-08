-- Migration: 20261207_phase2_model_variants.sql
-- Description: Stores original + LOD variant metadata, content hashes, and optimization status.

create table if not exists public.model_assets (
    id uuid default gen_random_uuid() primary key,
    artwork_id uuid references public.artworks(id) on delete set null,
    owner_id uuid references public.profiles(id) on delete cascade not null,
    content_hash text not null,
    status text not null default 'pending' check (status in ('pending', 'processing', 'ready', 'failed')),
    error text,
    original_path text not null,
    original_bytes bigint not null,
    tiny_path text,
    tiny_bytes bigint,
    tiny_triangles integer,
    mid_path text,
    mid_bytes bigint,
    mid_triangles integer,
    high_path text,
    high_bytes bigint,
    high_triangles integer,
    ktx2_enabled boolean not null default false,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);

create index if not exists idx_model_assets_owner_hash on public.model_assets (owner_id, content_hash);
create index if not exists idx_model_assets_artwork_id on public.model_assets (artwork_id);

alter table public.model_assets enable row level security;

create policy "Public can view ready model assets"
    on public.model_assets for select
    using (status = 'ready');

create policy "Owners have full CRUD on their model assets"
    on public.model_assets for all
    using (auth.uid() = owner_id)
    with check (auth.uid() = owner_id);

alter table public.artworks
    add column if not exists model_asset_id uuid references public.model_assets(id) on delete set null,
    add column if not exists model_variants jsonb;
