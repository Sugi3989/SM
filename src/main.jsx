import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createClient } from '@supabase/supabase-js';
import { DndContext, PointerSensor, TouchSensor, useSensor, useSensors, closestCenter } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy, arrayMove } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Search, Plus, GripVertical, ExternalLink, Trash2, Gamepad2, Sparkles, AlertCircle, RefreshCw } from 'lucide-react';
import './style.css';
import './ai.css';

const supabase = import.meta.env.VITE_SUPABASE_URL && import.meta.env.VITE_SUPABASE_ANON_KEY
  ? createClient(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_ANON_KEY)
  : null;
const money = (value) => value == null
  ? '가격 정보 없음'
  : new Intl.NumberFormat('ko-KR', { style: 'currency', currency: 'KRW', maximumFractionDigits: 0 }).format(value);

function SteamUrl({ onSelect, disabled }) {
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  async function submit(event) {
    event.preventDefault();
    setError('');
    const match = url.match(/(?:store\.steampowered\.com\/app\/)(\d+)/i);
    if (!match) { setError('Steam 상점 게임 URL을 확인해 주세요.'); return; }
    try { await onSelect(match[1]); setUrl(''); } catch (caught) { setError(caught.message); }
  }
  return <form onSubmit={submit} className="url-form">
    <input value={url} onChange={(event) => setUrl(event.target.value)} placeholder="Steam 상점 URL 붙여넣기" aria-label="Steam 상점 URL" />
    <button disabled={disabled}><Plus size={17} /> URL로 추가</button>
    {error && <small className="error">{error}</small>}
  </form>;
}

function SearchBox({ onSelect, disabled }) {
  const [query, setQuery] = useState('');
  const [items, setItems] = useState([]);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!query.trim() || query.length < 2) { setItems([]); return undefined; }
    const timer = setTimeout(async () => {
      try {
        if (!supabase) throw Error('Supabase 설정 후 게임 검색을 사용할 수 있습니다.');
        const { data, error: invokeError } = await supabase.functions.invoke('steam-search', { body: { query } });
        if (invokeError) throw invokeError;
        setItems(data?.items || []);
        setError('');
      } catch (caught) {
        setItems([]);
        setError(caught.message || '검색할 수 없습니다.');
      }
    }, 350);
    return () => clearTimeout(timer);
  }, [query]);
  return <div className="search-wrap">
    <div className="search-input"><Search size={18} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Steam 게임 이름 검색" aria-label="게임 이름 검색" /></div>
    {(items.length > 0 || error) && <div className="search-results">
      {error && <p className="error">{error}</p>}
      {items.map((item) => <button key={item.appid} onClick={async () => {
        try { await onSelect(item.appid); setQuery(''); } catch (caught) { setError(caught.message); }
      }} disabled={disabled}>
        <img src={item.image || ''} alt="" /><span>{item.name}</span><Plus size={16} />
      </button>)}
    </div>}
  </div>;
}

function AiDetails({ game, compact = false }) {
  return <div className={compact ? 'ai-details compact' : 'ai-details'}>
    {game.ai_summary && <p className="ai-summary">{game.ai_summary}</p>}
    {game.ai_review_summary && <p className="ai-review"><b>리뷰 요약</b> · {game.ai_review_summary}</p>}
  </div>;
}

function GameCard({ game, onDelete, onOwner }) {
  const catalog = game.game_catalog || {};
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: game.app_id });
  return <article ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition, opacity: isDragging ? 0.5 : 1 }} className="game-card">
    <button className="drag" {...attributes} {...listeners} aria-label="순서 바꾸기"><GripVertical size={19} /></button>
    <img className="cover" src={catalog.header_image || `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${game.app_id}/header.jpg`} onError={(event) => { event.currentTarget.style.visibility = 'hidden'; }} alt="" />
    <div className="game-info">
      <h3>{catalog.name || `App ${game.app_id}`}</h3>
      <div className="badges">{catalog.discount_percent > 0 && <span className="sale">할인중! -{catalog.discount_percent}%</span>}{catalog.early_access && <span className="early">얼액</span>}</div>
      <p>{(catalog.genres || []).join(' · ') || '장르 정보 없음'}</p>
      <div className="cost">{catalog.discount_percent > 0 && <del>{money(catalog.original_price)}</del>}<strong>{money(catalog.final_price)}</strong></div>
      <AiDetails game={catalog} compact />
      <label className="owner">등록자 <input value={game.owner_name || ''} onChange={(event) => onOwner(game.app_id, event.target.value)} onBlur={(event) => onOwner(game.app_id, event.target.value, true)} maxLength={60} /></label>
    </div>
    <div className="game-actions">
      <a href={`https://store.steampowered.com/app/${game.app_id}/?l=koreana`} target="_blank" rel="noreferrer" aria-label="Steam 상점으로 이동"><ExternalLink size={18} /></a>
      <button onClick={() => onDelete(game)} aria-label="게임 삭제"><Trash2 size={18} /></button>
    </div>
  </article>;
}

function RecommendationCard({ recommendation, onRegister, disabled }) {
  const game = recommendation.game_catalog || {};
  return <article className="recommend-card">
    <img src={game.header_image || ''} alt="" />
    <div className="recommend-body">
      <div className="badges">
        {recommendation.is_new_release && <span className="new">신작!</span>}
        {game.korean_supported === false && <span className="fallback">한국어 미지원</span>}
      </div>
      <h4>{game.name || `App ${recommendation.app_id}`}</h4>
      <p>{game.review_count?.toLocaleString('ko-KR') || '—'}개 리뷰 · 긍정 {game.positive_percent ?? '—'}%</p>
      <AiDetails game={game} />
      <div className="recommend-actions">
        <button onClick={() => onRegister(recommendation.app_id)} disabled={disabled}><Plus size={15} /> 내 목록에 추가</button>
        <a href={`https://store.steampowered.com/app/${recommendation.app_id}/?l=koreana`} target="_blank" rel="noreferrer">Steam 상점 <ExternalLink size={13} /></a>
      </div>
    </div>
  </article>;
}

function App() {
  const [tab, setTab] = useState('library');
  const [games, setGames] = useState([]);
  const [recommendations, setRecommendations] = useState([]);
  const [categories, setCategories] = useState([]);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [recommendationRefreshing, setRecommendationRefreshing] = useState(false);
  const [categoryOpen, setCategoryOpen] = useState(false);
  const [categoryDraft, setCategoryDraft] = useState('Action');
  const [registerTarget, setRegisterTarget] = useState(null);
  const [ownerDraft, setOwnerDraft] = useState('');

  async function refresh() {
    if (!supabase) { setLoading(false); return; }
    const [gameResult, recommendationResult, categoryResult] = await Promise.all([
      supabase.from('registered_games').select('*, game_catalog(*)').order('position'),
      supabase.from('daily_recommendations').select('*, game_catalog(*)').order('position'),
      supabase.from('recommendation_categories').select('*').order('position'),
    ]);
    if (gameResult.error || recommendationResult.error || categoryResult.error) setNotice('데이터를 불러오지 못했습니다. Supabase 설정과 SQL 적용 여부를 확인해 주세요.');
    else {
      setGames(gameResult.data || []);
      setRecommendations(recommendationResult.data || []);
      setCategories(categoryResult.data || []);
    }
    setLoading(false);
  }

  useEffect(() => {
    refresh();
    if (!supabase) return undefined;
    const channel = supabase.channel('public-changes')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'registered_games' }, refresh)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'daily_recommendations' }, refresh)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'recommendation_categories' }, refresh)
      .subscribe();
    return () => supabase.removeChannel(channel);
  }, []);

  async function register(id) {
    if (!supabase) throw Error('Supabase 연결이 아직 설정되지 않았습니다.');
    if (games.some((game) => String(game.app_id) === String(id))) throw Error('이 게임은 이미 등록되어 있습니다.');
    setRegisterTarget(id);
    setOwnerDraft('');
  }

  async function confirmRegister(event) {
    event.preventDefault();
    const owner = ownerDraft.trim();
    if (!owner) { setNotice('등록자 이름을 입력해 주세요.'); return; }
    setBusy(true);
    try {
      const { data, error } = await supabase.functions.invoke('steam-register', { body: { app_id: Number(registerTarget), owner_name: owner } });
      if (error) throw error;
      if (!data?.ok) throw Error(data?.message || data?.error || '등록할 수 없습니다.');
      setNotice(data.analysis_available ? 'AI 게임 소개와 리뷰 분석을 포함해 등록했습니다.' : '게임을 등록했습니다. AI 분석은 현재 사용할 수 없어 Steam 정보로 표시합니다.');
      setRegisterTarget(null);
      await refresh();
    } catch (error) {
      setNotice(error.message || '게임을 등록할 수 없습니다.');
    } finally { setBusy(false); }
  }

  async function refreshRecommendations() {
    if (!supabase || recommendationRefreshing || busy) return;
    if (!window.confirm('지금 추천 목록을 새로 갱신할까요? 모든 방문자에게 새 목록이 표시됩니다.')) return;
    setRecommendationRefreshing(true);
    setNotice('추천 목록을 갱신하고 있습니다. 완료될 때까지 잠시 기다려 주세요.');
    try {
      const { data, error } = await supabase.functions.invoke('refresh-recommendations-test', { body: {} });
      if (error) {
        let detail = '';
        try { detail = (await error.context?.clone?.().json())?.error || ''; } catch { /* Keep the client error. */ }
        throw Error(detail || error.message);
      }
      if (!data?.ok) throw Error(data?.error || '추천 목록을 갱신하지 못했습니다.');
      setNotice('추천 목록을 갱신했습니다.');
      await refresh();
    } catch (error) {
      setNotice(error.message || '추천 목록을 갱신하지 못했습니다.');
    } finally { setRecommendationRefreshing(false); }
  }

  async function removeGame(game) {
    if (!window.confirm(`“${game.game_catalog?.name || game.app_id}” 게임을 삭제할까요?`)) return;
    const { error } = await supabase.from('registered_games').delete().eq('app_id', game.app_id);
    if (error) setNotice(error.message);
    else { setNotice('게임을 삭제했습니다.'); refresh(); }
  }

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 120, tolerance: 8 } }),
  );

  async function reorder(event) {
    if (!event.over || event.active.id === event.over.id) return;
    const next = arrayMove(games, games.findIndex((game) => game.app_id === event.active.id), games.findIndex((game) => game.app_id === event.over.id));
    setGames(next);
    const { error } = await supabase.rpc('reorder_registered_games', { p_app_ids: next.map((game) => game.app_id) });
    if (error) { setNotice('순서를 저장하지 못했습니다. 최신 목록을 다시 불러옵니다.'); refresh(); }
  }

  async function updateOwner(id, value, save = false) {
    setGames((previous) => previous.map((game) => game.app_id === id ? { ...game, owner_name: value } : game));
    if (save) {
      const { error } = await supabase.from('registered_games').update({ owner_name: value.trim() }).eq('app_id', id);
      if (error) setNotice(error.message);
    }
  }

  const categoryOptions = ['Action', 'Casual', 'Indie', 'Massively Multiplayer', 'Racing', 'Simulation', 'Sports'];
  function openCategoryDialog() {
    const available = categoryOptions.find((name) => !categories.some((category) => category.name.toLowerCase() === name.toLowerCase()));
    if (!available) { setNotice('추가할 수 있는 Steam 공식 장르가 더 없습니다.'); return; }
    setCategoryDraft(available);
    setCategoryOpen(true);
  }

  async function addCategory() {
    if (!supabase) { setNotice('먼저 Supabase를 연결해 주세요.'); return; }
    if (categories.some((category) => category.name.toLowerCase() === categoryDraft.toLowerCase())) { setNotice('이 카테고리는 이미 등록되어 있습니다.'); return; }
    const position = Math.max(-1, ...categories.map((category) => category.position)) + 1;
    const { error } = await supabase.from('recommendation_categories').insert({ name: categoryDraft, is_default: false, position });
    if (error) setNotice(error.message);
    else { setCategoryOpen(false); refresh(); }
  }

  async function removeCategory(category) {
    if (category.is_default) { setNotice('기본 카테고리는 보호되어 삭제할 수 없습니다.'); return; }
    if (!window.confirm(`“${category.name}” 카테고리를 삭제할까요? 해당 추천 항목도 제거됩니다.`)) return;
    const { error } = await supabase.from('recommendation_categories').delete().eq('id', category.id);
    if (error) setNotice(error.message); else refresh();
  }

  return <main>
    <header>
      <div className="brand"><div className="logo"><Gamepad2 /></div><div><b>게임 메모장</b><small>Steam 게임 라이브러리</small></div></div>
      <div className="header-note"><span className="live-dot" />공유 목록 <b>모두와 동기화</b></div>
    </header>
    <section className="hero">
      <div><span className="hero-kicker">스팀 게임 기준</span><h1>해볼 게임 목록</h1></div>
      <div className="hero-mark"><Gamepad2 size={100} /><Sparkles size={28} /></div>
    </section>
    <section className="add-panel">
      <div className="panel-heading"><div><span className="eyebrow">게임 등록</span><h2>언젠가 할 게임 담아두기</h2></div><span className="steam-pill">STEAM</span></div>
      <div className="add-methods"><SteamUrl onSelect={register} disabled={busy} /><div className="or">또는</div><SearchBox onSelect={register} disabled={busy} /></div>
    </section>
    {notice && <div className="notice" role="status"><AlertCircle size={17} />{notice}<button onClick={() => setNotice('')}>닫기</button></div>}
    <nav className="tabs">
      <button className={tab === 'library' ? 'active' : ''} onClick={() => setTab('library')}>내 게임 <span>{games.length}</span></button>
      <button className={tab === 'recommendations' ? 'active' : ''} onClick={() => setTab('recommendations')}>오늘의 추천 <span>{recommendations.length}</span></button>
    </nav>
    {tab === 'library' ? <section>
      <div className="section-title"><div><h2>등록된 게임</h2><p>점자 표시를 드래그하여 순서 변경</p></div><span>{games.length} GAMES</span></div>
      {!supabase && <div className="setup-card">시작하려면 Supabase 프로젝트를 만들고 제공된 SQL을 적용한 다음 <code>.env</code>에 접속 정보를 입력하세요.</div>}
      {loading ? <p className="empty">불러오는 중…</p> : games.length === 0
        ? <div className="empty"><Gamepad2 size={34} /><b>아직 등록된 게임이 없어요</b><span>위 입력창에서 첫 게임을 추가해보세요.</span></div>
        : <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={reorder}>
          <SortableContext items={games.map((game) => game.app_id)} strategy={verticalListSortingStrategy}>
            <div className="game-list">{games.map((game) => <GameCard key={game.app_id} game={game} onDelete={removeGame} onOwner={updateOwner} />)}</div>
          </SortableContext>
        </DndContext>}
    </section> : <section>
      <div className="section-title recommendation-title"><div className="recommendation-heading"><h2>오늘의 추천</h2><span>오전 9시 이후 갱신</span></div><div className="recommendation-controls"><button className="refresh-recommendations" onClick={refreshRecommendations} disabled={!supabase || busy || recommendationRefreshing} title="추천 목록 새로 고침"><RefreshCw size={15} className={recommendationRefreshing ? 'is-spinning' : ''} /><span>{recommendationRefreshing ? '갱신 중…' : '새로 고침'}</span></button><button className="add-category" onClick={openCategoryDialog}><Plus size={16} /> 카테고리 추가</button></div></div>
      {!recommendations.length
        ? <div className="empty"><Sparkles size={34} /><b>추천 목록이 아직 준비되지 않았어요</b><span>Supabase Cron 설정 후 후보를 찾으면 자동으로 표시됩니다.</span></div>
        : categories.map((category) => {
          const categoryRecommendations = recommendations.filter((item) => item.category_id === category.id);
          return <div className="recommend-group" key={category.id}>
            <div className="category-title"><h3>{category.name}</h3><button onClick={() => removeCategory(category)} title="카테고리 삭제"><Trash2 size={16} /></button></div>
            <div className="recommend-grid">{categoryRecommendations.map((item) => <RecommendationCard key={item.app_id} recommendation={item} onRegister={register} disabled={busy} />)}</div>
          </div>;
        })}
    </section>}
    {categoryOpen && <div className="modal-backdrop" role="presentation" onClick={() => setCategoryOpen(false)}>
      <section className="category-modal" role="dialog" aria-modal="true" aria-labelledby="category-modal-title" onClick={(event) => event.stopPropagation()}>
        <span className="eyebrow">추천 카테고리</span><h2 id="category-modal-title">카테고리 추가</h2><p>아직 추가하지 않은 Steam 공식 장르를 선택하세요.</p>
        <label htmlFor="category-select">카테고리</label>
        <select id="category-select" value={categoryDraft} onChange={(event) => setCategoryDraft(event.target.value)}>{categoryOptions.map((name) => <option key={name} value={name} disabled={categories.some((category) => category.name.toLowerCase() === name.toLowerCase())}>{name}</option>)}</select>
        <div className="modal-actions"><button className="cancel" onClick={() => setCategoryOpen(false)}>취소</button><button className="confirm" onClick={addCategory} disabled={categories.some((category) => category.name.toLowerCase() === categoryDraft.toLowerCase())}>추가</button></div>
      </section>
    </div>}
    {registerTarget !== null && <div className="modal-backdrop" role="presentation" onClick={() => !busy && setRegisterTarget(null)}>
      <form className="category-modal" role="dialog" aria-modal="true" aria-labelledby="register-modal-title" onSubmit={confirmRegister} onClick={(event) => event.stopPropagation()}>
        <span className="eyebrow">게임 등록</span><h2 id="register-modal-title">등록자 이름</h2><p>이 게임을 추가한 사람의 이름을 입력해 주세요.</p>
        <label htmlFor="owner-name-input">등록자</label>
        <input id="owner-name-input" className="owner-name-input" value={ownerDraft} onChange={(event) => setOwnerDraft(event.target.value)} maxLength={60} autoFocus />
        <div className="modal-actions"><button type="button" className="cancel" onClick={() => setRegisterTarget(null)} disabled={busy}>취소</button><button type="submit" className="confirm" disabled={busy}>{busy ? '등록 중…' : '추가'}</button></div>
      </form>
    </div>}
    <footer>AI 분석은 Steam 설명과 최근 리뷰 표본을 바탕으로 생성됩니다. 게임 정보와 상점 링크는 Steam에서 제공됩니다.</footer>
  </main>;
}

createRoot(document.getElementById('root')).render(<App />);
