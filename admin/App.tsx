import { createContext, useContext, useEffect, useState } from 'react';
import { Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { api, type Me } from './api';
import ConfigHouse from './pages/ConfigHouse';
import DataHouse from './pages/DataHouse';
import Login from './pages/Login';
import Subscriptions from './pages/Subscriptions';
import TrainingHouse from './pages/TrainingHouse';

interface AuthValue {
  user: Me | null;
  loading: boolean;
  setUser: (user: Me | null) => void;
}

const AuthContext = createContext<AuthValue>({ user: null, loading: true, setUser: () => {} });
export const useAuth = () => useContext(AuthContext);

/** 老版 2D 房间页已退役：/admin 根路径整页跳回 3D 小屋（站点根，不走 React 路由）。 */
function HomeRedirect() {
  useEffect(() => { window.location.replace('/'); }, []);
  return <div className="center-screen">正在回到 3D 小屋…</div>;
}

/** 打开站点根的 3D 小屋。控制台挂在 /admin 下，得整页跳出去。 */
const open3dHome = () => { window.location.href = '/'; };

export default function App() {
  const [user, setUser] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const [navError, setNavError] = useState('');
  const navigate = useNavigate();

  useEffect(() => {
    api
      .me()
      .then(setUser)
      .catch(() => setUser(null))
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <div className="center-screen">正在叫醒猫咪…</div>;

  const admin = user?.role === 'admin';

  return (
    <AuthContext.Provider value={{ user, loading, setUser }}>
      {user && (
        <nav className="topbar">
          <button className="brand" onClick={open3dHome}>Meow House</button>
          <div className="nav-links">
            <button onClick={open3dHome}>小屋</button>
            <button onClick={() => navigate('/data')}>数据屋</button>
            <button onClick={() => navigate('/subscriptions')}>订阅中心</button>
            {admin && <button onClick={() => navigate('/training')}>培训屋</button>}
            {admin && <button onClick={() => navigate('/config')}>配置屋</button>}
            <span className="user">
              {user.display_name} · {admin ? '管理员' : '成员'}
            </span>
            <button
              onClick={async () => {
                setNavError('');
                try {
                  await api.logout();
                  setUser(null);
                  navigate('/login');
                } catch (error) {
                  setNavError(error instanceof Error ? error.message : '退出失败');
                }
              }}
            >
              退出
            </button>
            {navError && <span className="error">退出失败：{navError}</span>}
          </div>
        </nav>
      )}
      <Routes>
        <Route path="/login" element={user ? <Navigate to="/" /> : <Login />} />
        <Route path="/" element={user ? <HomeRedirect /> : <Navigate to="/login" />} />
        <Route path="/data" element={user ? <DataHouse /> : <Navigate to="/login" />} />
        <Route path="/subscriptions" element={user ? <Subscriptions /> : <Navigate to="/login" />} />
        <Route path="/training" element={user && admin ? <TrainingHouse /> : <Navigate to="/login" />} />
        <Route path="/config" element={user && admin ? <ConfigHouse /> : <Navigate to="/login" />} />
      </Routes>
    </AuthContext.Provider>
  );
}
