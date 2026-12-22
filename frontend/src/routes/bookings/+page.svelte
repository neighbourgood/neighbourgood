<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { t } from 'svelte-i18n';
	import { api } from '#lib/api.ts';
	import { isLoggedIn, user } from '#lib/stores/auth.ts';
	import { statusColor, type Booking, type ReviewOut } from '#lib/types.ts';
	import { offlineQueue, removeFromQueue, type QueuedRequest } from '#lib/stores/offline.ts';
	import Icon from '#lib/components/Icon.svelte';

	let bookings: Booking[] = $state([]);
	let total = $state(0);
	let loading = $state(true);
	let roleFilter = $state('');
	let statusFilter = $state('');

	// Review state
	let reviewingBookingId = $state<number | null>(null);
	let reviewRating = $state(5);
	let reviewComment = $state('');
	let submittingReview = $state(false);
	// Who has reviewed each completed booking. "Reviewed by me" is derived so it is right
	// even when the reviews arrive before /users/me has filled $user.
	let reviewersByBooking = $state<Record<number, number[]>>({});
	const reviewedBookings = $derived(
		new Set(
			Object.entries(reviewersByBooking)
				.filter(([, ids]) => $user != null && ids.includes($user.id))
				.map(([id]) => Number(id))
		)
	);
	let actionError = $state('');
	// The booking whose approve/reject/cancel/done request is in flight, so a
	// double click cannot send a second transition that the server then refuses.
	let busyBooking = $state<number | null>(null);
	// Filters can change while a request is in flight; only the newest response is shown.
	let loadSeq = 0;

	async function loadBookings() {
		const seq = ++loadSeq;
		loading = true;
		try {
			const params = new URLSearchParams();
			if (roleFilter) params.set('role', roleFilter);
			if (statusFilter) params.set('status', statusFilter);
			// The API pages at 20 by default and this page has no paging, so ask for the maximum
			params.set('limit', '100');
			const res = await api<{ items: Booking[]; total: number }>(
				`/bookings?${params.toString()}`,
				{ auth: true }
			);
			if (seq !== loadSeq) return;
			bookings = Array.isArray(res?.items) ? res.items : [];
			total = res?.total ?? 0;
			const completedIds = bookings.filter(b => b.status === 'completed').map(b => b.id);
			if (completedIds.length > 0) {
				loadReviewStatus(completedIds);
			}
		} catch (err) {
			if (seq !== loadSeq) return;
			bookings = [];
			actionError = err instanceof Error ? err.message : $t('common.load_failed');
		} finally {
			if (seq === loadSeq) loading = false;
		}
	}

	async function updateStatus(bookingId: number, newStatus: string) {
		if (busyBooking !== null) return;
		busyBooking = bookingId;
		actionError = '';
		try {
			await api(`/bookings/${bookingId}`, {
				method: 'PATCH',
				auth: true,
				body: { status: newStatus }
			});
			await loadBookings();
		} catch (err) {
			actionError = err instanceof Error ? err.message : $t('common.error');
		} finally {
			busyBooking = null;
		}
	}

	// Until /users/me has resolved nobody is "the owner" or "the borrower", so a
	// request of your own never shows Approve/Reject for a moment.
	function isOwnerOf(b: Booking): boolean {
		return $user != null && b.borrower_id !== $user.id;
	}

	function isBorrowerOf(b: Booking): boolean {
		return b.borrower_id === $user?.id;
	}

	async function loadReviewStatus(bookingIds: number[]) {
		const entries = await Promise.all(
			bookingIds.map(async (id) => {
				try {
					const reviews = await api<ReviewOut[]>(`/reviews/booking/${id}`);
					return [id, reviews.map((r) => r.reviewer_id)] as const;
				} catch {
					return [id, []] as const;
				}
			})
		);
		reviewersByBooking = Object.fromEntries(entries);
	}

	async function submitReview() {
		if (!reviewingBookingId || submittingReview) return;
		submittingReview = true;
		try {
			await api('/reviews', {
				method: 'POST',
				auth: true,
				body: {
					booking_id: reviewingBookingId,
					rating: reviewRating,
					comment: reviewComment || null,
				},
			});
			if ($user) {
				const id = reviewingBookingId;
				reviewersByBooking = { ...reviewersByBooking, [id]: [...(reviewersByBooking[id] ?? []), $user.id] };
			}
			reviewingBookingId = null;
			reviewRating = 5;
			reviewComment = '';
		} catch (err) {
			actionError = err instanceof Error ? err.message : $t('common.error');
		} finally {
			submittingReview = false;
		}
	}

	onMount(() => {
		if (!$isLoggedIn) goto('/login');
	});

	// Runs once on mount and again whenever a filter changes
	$effect(() => {
		roleFilter;
		statusFilter;
		if ($isLoggedIn) loadBookings();
	});
</script>

<svelte:head>
	<title>{$t('bookings.title')} - NeighbourGood</title>
</svelte:head>

{#if !$isLoggedIn}
	<div class="empty-state">
		<p>{$t('bookings.login_required')}</p>
	</div>
{:else}
	<div class="bookings-page">
		<div class="page-header">
			<h1>{$t('bookings.title')}</h1>
		</div>

		{#if actionError}
			<div class="alert alert-error" role="alert">{actionError}</div>
		{/if}

		{#if $offlineQueue.length > 0}
			<div class="queued-section">
				<h2 class="queued-heading">
					<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
						<line x1="1" y1="1" x2="23" y2="23"/>
						<path d="M16.72 11.06A10.94 10.94 0 0 1 19 12.55"/>
						<path d="M5 12.55a10.94 10.94 0 0 1 5.17-2.39"/>
						<path d="M10.71 5.05A16 16 0 0 1 22.56 9"/>
						<path d="M1.42 9a15.91 15.91 0 0 1 4.7-2.88"/>
						<path d="M8.53 16.11a6 6 0 0 1 6.95 0"/>
						<line x1="12" y1="20" x2="12.01" y2="20"/>
					</svg>
					{$t('bookings.offline_pending')}
				</h2>
				<p class="queued-subtext">{$t('bookings.offline_hint')}</p>
				{#each $offlineQueue as req (req.id)}
					<div class="queued-row">
						<div class="queued-info">
							<span class="queued-label">{req.label}</span>
							<span class="queued-date">{$t('bookings.queued_at', { values: { date: new Date(req.createdAt).toLocaleString() } })}</span>
						</div>
						<button class="btn btn-danger-outline btn-sm" onclick={() => removeFromQueue(req.id)} title={$t('bookings.remove_from_queue')}>
							{$t('common.cancel')}
						</button>
					</div>
				{/each}
			</div>
		{/if}

		<div class="filter-bar">
			<select class="input" bind:value={roleFilter}>
				<option value="">{$t('common.all')}</option>
				<option value="borrower">{$t('bookings.my_requests')}</option>
				<option value="owner">{$t('bookings.incoming')}</option>
			</select>
			<select class="input" bind:value={statusFilter}>
				<option value="">{$t('bookings.any_status')}</option>
				<option value="pending">{$t('bookings.status_pending')}</option>
				<option value="approved">{$t('bookings.status_approved')}</option>
				<option value="rejected">{$t('bookings.status_rejected')}</option>
				<option value="cancelled">{$t('bookings.status_cancelled')}</option>
				<option value="completed">{$t('bookings.status_completed')}</option>
			</select>
			<span class="result-count">{$t('bookings.count', { values: { count: total } })}</span>
		</div>

		{#if loading}
			<div class="booking-table" role="status" aria-live="polite" aria-busy="true">
				<span class="sr-only">{$t('common.loading')}</span>
				{#each [1, 2, 3] as n (n)}
					<div class="card booking-row" aria-hidden="true">
						<div class="booking-info">
							<span class="skeleton" style="height: 1.1rem; width: 55%"></span>
							<span class="skeleton" style="height: 0.8rem; width: 35%; margin-top: 0.6rem"></span>
						</div>
					</div>
				{/each}
			</div>
		{:else if bookings.length === 0}
			<div class="empty-state">
				<span class="empty-icon"><Icon name="calendar" size={26} /></span>
				<p>{$t('bookings.no_bookings')}</p>
				<a href="/resources" class="btn btn-primary">{$t('nav.browse')}</a>
			</div>
		{:else}
			<div class="booking-table">
				{#each bookings as b}
					<div class="card booking-row">
						<div class="booking-info">
							<a href="/resources/{b.resource_id}" class="resource-link">
								{b.resource_title ?? $t('common.resource_number', { values: { id: b.resource_id } })}
							</a>
							<div class="booking-meta">
								<span class="dates">{b.start_date} &rarr; {b.end_date}</span>
								{#if isBorrowerOf(b)}
									<span class="role-tag">{$t('bookings.you_requested')}</span>
								{:else}
									<span class="role-tag">{$t('bookings.requested_by', { values: { name: b.borrower?.display_name ?? '' } })}</span>
								{/if}
							</div>
							{#if b.message}
								<p class="message">"{b.message}"</p>
							{/if}
						</div>
						<div class="booking-actions">
							<span class="status status-pill" style="color: {statusColor(b.status)}">{$t(`bookings.status_${b.status}`)}</span>
							{#if b.status === 'pending' && isOwnerOf(b)}
								<button class="btn btn-primary btn-sm" disabled={busyBooking === b.id} onclick={() => updateStatus(b.id, 'approved')}>{$t('bookings.approve')}</button>
								<button class="btn btn-danger-outline btn-sm" disabled={busyBooking === b.id} onclick={() => updateStatus(b.id, 'rejected')}>{$t('bookings.reject')}</button>
							{/if}
							{#if b.status === 'pending' && isBorrowerOf(b)}
								<button class="btn btn-danger-outline btn-sm" disabled={busyBooking === b.id} onclick={() => updateStatus(b.id, 'cancelled')}>{$t('bookings.cancel')}</button>
							{/if}
							{#if b.status === 'approved'}
								{#if isOwnerOf(b)}
									<button class="btn btn-primary btn-sm" disabled={busyBooking === b.id} onclick={() => updateStatus(b.id, 'completed')}>{$t('bookings.mark_done')}</button>
									<button class="btn btn-secondary btn-sm" disabled={busyBooking === b.id} onclick={() => updateStatus(b.id, 'cancelled')}>{$t('bookings.cancel')}</button>
								{/if}
								{#if isBorrowerOf(b)}
									<button class="btn btn-danger-outline btn-sm" disabled={busyBooking === b.id} onclick={() => updateStatus(b.id, 'cancelled')}>{$t('bookings.cancel')}</button>
								{/if}
							{/if}
							{#if b.status === 'completed' && !reviewedBookings.has(b.id)}
								<button
									class="btn btn-secondary btn-sm"
									onclick={() => { reviewingBookingId = reviewingBookingId === b.id ? null : b.id; }}
								>
									{$t('bookings.leave_review')}
								</button>
							{/if}
							{#if b.status === 'completed' && reviewedBookings.has(b.id)}
								<span class="badge badge-success"><Icon name="check" size={12} />{$t('bookings.reviewed')}</span>
							{/if}
						</div>

						{#if reviewingBookingId === b.id}
							<div class="review-form fade-in">
								<div class="star-row">
									{#each [1, 2, 3, 4, 5] as star}
										<button
											type="button"
											class="star-btn"
											class:active={reviewRating >= star}
											aria-pressed={reviewRating >= star}
											onclick={() => (reviewRating = star)}
										><Icon name="star" size={24} filled={reviewRating >= star} /></button>
									{/each}
								</div>
								<textarea
									class="input"
									bind:value={reviewComment}
									placeholder={$t('bookings.comment_optional')}
									rows="2"
								></textarea>
								<div class="review-actions">
									<button class="btn btn-primary btn-sm" class:is-loading={submittingReview} onclick={submitReview} disabled={submittingReview}>
										{submittingReview ? $t('bookings.submitting') : $t('bookings.submit_review')}
									</button>
									<button class="btn btn-secondary btn-sm" onclick={() => (reviewingBookingId = null)}>{$t('bookings.cancel')}</button>
								</div>
							</div>
						{/if}
					</div>
				{/each}
			</div>
		{/if}
	</div>
{/if}

<style>
	.bookings-page {
		max-width: 900px;
	}

	h1 {
		font-size: 2.1rem;
		font-weight: 400;
		margin-bottom: 1.5rem;
	}

	.result-count {
		font-size: 0.85rem;
		color: var(--color-text-muted);
		margin-inline-start: auto;
	}

	.booking-table {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}

	.booking-row {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		align-items: flex-start;
		gap: 1rem;
		padding: 1rem;
	}

	.booking-info {
		flex: 1;
		min-width: 0;
	}

	.resource-link {
		font-weight: 600;
		font-size: 1rem;
		color: var(--color-text);
		text-decoration: none;
	}

	.resource-link:hover {
		color: var(--color-primary-text);
	}

	.booking-meta {
		display: flex;
		flex-wrap: wrap;
		gap: 0.15rem 0.75rem;
		font-size: 0.82rem;
		color: var(--color-text-muted);
		margin-top: 0.25rem;
	}

	.dates {
		white-space: nowrap;
	}


	.message {
		font-size: 0.85rem;
		color: var(--color-text-muted);
		margin-top: 0.35rem;
	}

	.booking-actions {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex-shrink: 0;
	}

	.booking-actions .status {
		margin-inline-end: auto;
	}

	/* Phones: stack the row, let actions wrap full-width with 44px targets */
	@media (max-width: 600px) {
		.booking-row {
			flex-direction: column;
			flex-wrap: nowrap;
			gap: 0.75rem;
		}

		.booking-actions {
			flex-wrap: wrap;
			width: 100%;
			padding-top: 0.75rem;
			border-top: 1px solid var(--color-border);
		}

		.booking-actions .btn {
			flex: 1;
		}

		.filter-bar .input {
			flex: 1;
			min-width: 0;
		}

		.result-count {
			flex-basis: 100%;
			margin-inline-start: 0;
		}
	}

	/* Reviews */
	.review-form {
		width: 100%;
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		padding-top: 0.75rem;
		border-top: 1px solid var(--color-border);
	}

	.star-row {
		display: flex;
		gap: 0.15rem;
	}

	.star-btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-width: var(--tap-target);
		min-height: var(--tap-target);
		background: none;
		border: none;
		cursor: pointer;
		color: var(--color-border-hover);
		padding: 0;
		line-height: 1;
		transition: color var(--transition-fast);
	}

	.star-btn.active {
		color: var(--color-rating);
	}

	.review-actions {
		display: flex;
		gap: 0.5rem;
	}

	/* ── Offline queue section ────────────────────────────────── */

	.queued-section {
		background: var(--color-warning-bg);
		border: 1px solid var(--color-warning);
		border-radius: var(--radius);
		padding: 1rem 1.25rem;
		margin-bottom: 1.5rem;
	}

	.queued-heading {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		font-size: 0.9rem;
		font-weight: 700;
		color: var(--color-warning);
		margin-bottom: 0.25rem;
	}

	.queued-subtext {
		font-size: 0.82rem;
		color: var(--color-text-muted);
		margin-bottom: 0.75rem;
	}

	.queued-row {
		display: flex;
		align-items: center;
		gap: 1rem;
		padding: 0.6rem 0;
		border-top: 1px solid var(--color-border);
	}

	.queued-info {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 0.15rem;
	}

	.queued-label {
		font-size: 0.88rem;
		font-weight: 500;
		color: var(--color-text);
	}

	.queued-date {
		font-size: 0.75rem;
		color: var(--color-text-muted);
	}

</style>
